import { readdirSync, readFileSync } from "node:fs";
import { expandFakeSecrets } from "@opscrew/core/testing";
import { parseGameConfigXmlTokens } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { FieldValue, GameConfigField } from "./adapter";
import { parseGameConfigPointer } from "./pointer";
import { parseXmlTokens, xmlAdapter } from "./xml";

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const utf8 = (text: string) => new TextEncoder().encode(text);

const fixture = (name: string): string =>
  expandFakeSecrets(readFileSync(new URL(`./__fixtures__/xml/${name}`, import.meta.url), "utf8"));

const rw = { access: "read-write" } as const;
const string = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "string",
  maxLength: 128,
});
const integer = (pointer: string): GameConfigField => ({
  pointer,
  ...rw,
  type: "integer",
  min: 0,
  max: 100000,
});
const flag = (pointer: string, text?: [string, string]): GameConfigField => ({
  pointer,
  ...rw,
  type: "boolean",
  ...(text ? { text } : {}),
});

function parsed(text: string) {
  const doc = xmlAdapter.parse(utf8(text));
  if ("code" in doc) throw new Error(`refused: ${doc.code} at ${doc.line}`);
  return doc;
}

/** What each pointer reads as: its value, or its state. */
const reads = (text: string, fields: readonly GameConfigField[]) =>
  xmlAdapter
    .read(parsed(text), fields)
    .map((read) => (read.state === "set" ? read.value : `<${read.state}>`));

function patch(text: string, field: GameConfigField, value: FieldValue) {
  const out = xmlAdapter.patch(parsed(text), new Map([[field.pointer, value]]), [field]);
  return "code" in out ? out : decode(out);
}

const sdtd = (name: string) => `/ServerSettings/property[@name=${name}]/@value`;

describe("each game's file", () => {
  it.each<[string, GameConfigField, FieldValue, FieldValue, string, string]>([
    [
      "sdtdserver.xml",
      string(sdtd("ServerName")),
      "OpsCrew fixture server",
      'A & B <"x"> it\'s',
      'value="OpsCrew fixture server"',
      'value="A &amp; B &lt;&quot;x&quot;&gt; it\'s"',
    ],
    [
      "sdtdserver.xml",
      integer(sdtd("ServerMaxPlayerCount")),
      8,
      12,
      '"ServerMaxPlayerCount"\tvalue="8"',
      '"ServerMaxPlayerCount"\tvalue="12"',
    ],
    ["sdtdserver.xml", flag(sdtd("EACEnabled")), true, false, "value='true' ", "value='false' "],
    [
      "sdtdserver.xml",
      string(sdtd("ServerLoginConfirmationText")),
      "",
      "Welcome",
      'ConfirmationText" value=""',
      'ConfirmationText" value="Welcome"',
    ],
    [
      "sdtdserver.xml",
      string(sdtd("GameName")),
      'My & your "game"',
      "",
      'value="My &amp; your &quot;game&quot;"',
      'value=""',
    ],
    // The root's own name is the server's title, not a setting's name.
    [
      "barotrauma.xml",
      integer("/serversettings/@maxplayers"),
      10,
      16,
      'maxplayers="10"',
      'maxplayers="16"',
    ],
    [
      "barotrauma.xml",
      string("/serversettings/@name"),
      "Secret Submarine",
      "Sub",
      'name="Secret Submarine"',
      'name="Sub"',
    ],
    [
      "barotrauma.xml",
      flag("/serversettings/@AutoRestart", ["True", "False"]),
      false,
      true,
      'AutoRestart="False"',
      'AutoRestart="True"',
    ],
    [
      "stationeers.xml",
      string("/SettingData/ServerName"),
      "OpsCrew fixture server",
      'It\'s "x" <b>&amp;',
      "<ServerName>OpsCrew fixture server</",
      '<ServerName>It\'s "x" &lt;b&gt;&amp;amp;</',
    ],
    [
      "stationeers.xml",
      string("/SettingData/Difficulty"),
      "",
      "Hard",
      "<Difficulty />",
      "<Difficulty>Hard</Difficulty>",
    ],
    ["mtaserver.conf", integer("/config/maxplayers"), 32, 64, "<maxplayers>32<", "<maxplayers>64<"],
    [
      "mtaserver.conf",
      string("/config/resource[@src=play]/@startup"),
      "0",
      "1",
      'src="play" startup="0"',
      'src="play" startup="1"',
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

  it("parses every fixture", () => {
    for (const name of readdirSync(new URL("./__fixtures__/xml/", import.meta.url))) {
      expect("code" in xmlAdapter.parse(utf8(fixture(name))), name).toBe(false);
    }
  });
});

describe("what a file may hold", () => {
  it.each([
    ["a DOCTYPE", "<!DOCTYPE a>\n<a/>", 1],
    ["an entity declaration", '<a/>\n<!DOCTYPE a [<!ENTITY x "y">]>', 2],
    ["a processing instruction", "<?xml version='1.0'?>\n<?php x ?>\n<a/>", 2],
    ["a declaration that isn't first", "\n<?xml version='1.0'?><a/>", 2],
    ["another encoding", '<?xml version="1.0" encoding="utf-16"?>\n<a/>', 1],
    ["another version", '<?xml version="1.1"?>\n<a/>', 1],
    ["an unknown entity", "<a>\n&nbsp;</a>", 2],
    ["an unknown entity in an attribute", '<a>\n<b c="&x;"/></a>', 2],
    ["a bare ampersand", "<a>\nx & y</a>", 2],
    ["a character XML doesn't allow", "<a>\n&#0;</a>", 2],
    ["a character past Unicode's end", "<a>\n&#x110000;</a>", 2],
    ["a control character", "<a>\n\u0001</a>", 2],
    ["tags that don't match", "<a>\n<b></a></b>", 2],
    ["tags of other letter case", "<a>\n</A>", 2],
    ["an unclosed element", "<a>\n<b/>", 2],
    ["an unclosed tag", "<a>\n<b", 2],
    ["an unclosed attribute", '<a>\n<b c="x/></a>', 2],
    ["a < in an attribute", '<a>\n<b c="<"/></a>', 2],
    ["an attribute without quotes", "<a>\n<b c=1/></a>", 2],
    ["an attribute given twice", '<a>\n<b c="1" c="2"/></a>', 2],
    ["attributes without a space", '<a>\n<b c="1"d="2"/></a>', 2],
    ["two roots", "<a/>\n<b/>", 2],
    ["text outside the root", "<a/>\nx", 2],
    ["no root", "\n", 2],
    ["an empty file", "", 1],
    ["-- in a comment", "<a>\n<!-- x -- y --></a>", 2],
    ["an unclosed comment", "<a>\n<!-- x </a>", 2],
    ["]]> in text", "<a>\nx ]]></a>", 2],
    ["CDATA outside the root", "<a/>\n<![CDATA[x]]>", 2],
    ["an unclosed CDATA", "<a>\n<![CDATA[x</a>", 2],
    ["a lone carriage return", "<a>\n\r</a>", 2],
  ])("refuses %s", (_what, text, line) => {
    expect(xmlAdapter.parse(utf8(text))).toEqual({ code: "unsupported-content", line });
  });

  it("keeps CDATA, comments and mixed content, and places no value in them", () => {
    const text =
      "<a><b><![CDATA[</a>]]></b><c>x<!-- 1 --></c><d>x<e/>y</d><f><g>1</g></f><h>2</h></a>\n";
    const pointers = ["/a/b", "/a/c", "/a/d", "/a/f"];
    expect(reads(text, pointers.map(string))).toEqual(pointers.map(() => "<invalid>"));
    expect(patch(text, string("/a/b"), "x")).toEqual({ code: "unsupported-content" });
    expect(patch(text, integer("/a/h"), 3)).toBe(text.replace("2", "3"));
    const lines = '<a b="1\n2"><c>1\n2</c><d\n/></a>';
    const across = ["/a/@b", "/a/c", "/a/d"];
    expect(reads(lines, across.map(string))).toEqual(across.map(() => "<invalid>"));
    for (const pointer of across) {
      expect(patch(lines, string(pointer), "x")).toEqual({ code: "unsupported-content" });
    }
  });
});

describe("which element a pointer names", () => {
  const text =
    '<s><p name="A" value="1"/><p name="B" value="2"/><p name="B" value="3"/><q>1</q><q>2</q></s>';

  it("is ambiguous when two match, and missing when none does", () => {
    const pointers = ["/s/p[@name=A]/@value", "/s/p[@name=B]/@value", "/s/p/@value", "/s/q"];
    expect(reads(text, pointers.map(integer))).toEqual([1, ...Array(3).fill("<ambiguous>")]);
    expect(patch(text, integer("/s/p[@name=B]/@value"), 4)).toEqual({ code: "ambiguous" });
    for (const pointer of ["/s/p[@name=C]/@value", "/s/p[@name=A]/@min", "/S/q", "/s/r", "/s/@x"]) {
      expect(reads(text, [integer(pointer)]), pointer).toEqual(["<missing>"]);
      expect(patch(text, integer(pointer), 4)).toEqual({ code: "unsupported-content" });
    }
  });

  it("compares a selector with the attribute's own text", () => {
    expect(reads('<s><p name="A&amp;B" v="1"/></s>', [integer("/s/p[@name=A&B]/@v")])).toEqual([1]);
  });

  it("is sensitive when the file names the element as a secret", () => {
    for (const file of [
      '<s><p name="ServerPassword" value="x"/></s>',
      '<s><p value="x" KEY="rcon.token"/></s>',
      '<s><p id="Admin&#80;ass" value="x"/></s>',
      '<s><p value="x"><name>AdminPassword</name></p></s>',
      '<s><p title="ServerPassword" value="x"/></s>',
      '<s><p type="password" value="x"/></s>',
      '<s><p name="Server Password" value="x"/></s>',
      '<s><p for="rcon_password" value="x"/></s>',
      '<s><p value="x"><title>Server password</title></p></s>',
      '<s type="password"><p value="x"/></s>',
      '<s title="Admin Password"><p value="x"/></s>',
      '<s><key>AdminPassword</key><p value="x"/></s>',
    ]) {
      expect(reads(file, [string("/s/p/@value")]), file).toEqual(["<sensitive>"]);
      expect(patch(file, string("/s/p/@value"), "y")).toEqual({ code: "sensitive" });
    }
    const pairs = "<s><p><key>ServerPassword</key><value>x</value></p></s>";
    expect(reads(pairs, [string("/s/p/value")])).toEqual(["<sensitive>"]);
    const plist = "<dict><key>AdminPassword</key><string>p1</string></dict>";
    expect(reads(plist, [string("/dict/string")])).toEqual(["<sensitive>"]);
    expect(reads(`<plist>${plist}</plist>`, [string("/plist/dict/string")])).toEqual([
      "<sensitive>",
    ]);
    expect(reads('<s type="password">p1</s>', [string("/s")])).toEqual(["<sensitive>"]);
  });

  it("isn't sensitive for the server's own title or a sentence for players", () => {
    for (const file of [
      '<s name="Password Heroes"><p value="x"/></s>',
      '<s><name>The key to it</name><p value="x"/></s>',
      '<s motd="Ask for the password"><p value="x" hint="Its password is on our site"/></s>',
      '<s><p name="ServerName" type="string" value="x"/></s>',
    ]) {
      expect(reads(file, [string("/s/p/@value")]), file).toEqual(["x"]);
    }
  });

  it("isn't sensitive for a word that says how a server is listed", () => {
    for (const file of [
      '<server visibility="Private" slots="8"/>',
      '<server type="private" slots="8"/>',
      '<server access="private" motd="Keys" mode="session" slots="8"/>',
      '<server slots="8"><type>private</type><kind>key</kind></server>',
      '<server login="auth" slots="8"/>',
    ]) {
      expect(reads(file, [integer("/server/@slots")]), file).toEqual([8]);
    }
    const file = '<server motd="x" slots="8"/>';
    for (const value of ["private", "Keys"]) {
      expect(patch(file, string("/server/@motd"), value)).toBe(file.replace("x", value));
    }
    for (const file of [
      '<server type="password" slots="8"/>',
      '<server for="token" slots="8"/>',
      '<server type="private_key" slots="8"/>',
      '<server name="Private" slots="8"><key>key</key></server>',
      '<server slots="8"><name>private</name></server>',
      `<server a="${"a".repeat(2000)}" slots="8"/>`,
    ]) {
      expect(reads(file, [integer("/server/@slots")]), file).toEqual(["<sensitive>"]);
    }
  });

  it("reads a pointer's steps as the plan's schema does", () => {
    for (const pointer of [
      "/a",
      "/@a",
      "/a/b/@c",
      "/a/@b/c",
      "/a[@b=c d]/@e",
      "/a[@b=]/c",
      "/a[b=c]",
      "/a[@b=[c]]",
      "/a.b:c-d/@x.y",
      "/a b",
      "/a[@b=c~1d]/@e",
      "/1a",
      "/",
    ]) {
      const tokens = parseGameConfigPointer(pointer);
      expect(parseXmlTokens(tokens), pointer).toEqual(parseGameConfigXmlTokens(tokens));
    }
  });
});

describe("an element's text", () => {
  it("keeps the white space around it, and never guesses whether it counts", () => {
    const text = "<s><n>\n  5 </n><m> x </m><o> </o></s>";
    expect(reads(text, [integer("/s/n"), string("/s/m"), string("/s/o")])).toEqual([
      5,
      "<invalid>",
      "<invalid>",
    ]);
    expect(patch(text, integer("/s/n"), 6)).toBe(text.replace("5", "6"));
    expect(patch(text, string("/s/m"), "y")).toEqual({ code: "unsupported-content" });
    expect(patch("<s><m>x</m></s>", string("/s/m"), " y")).toEqual({ code: "invalid-value" });
  });

  it("goes into an empty element, whichever way it is written", () => {
    expect(patch("<s><m a='1' /></s>", string("/s/m"), "y")).toBe("<s><m a='1'>y</m></s>");
    expect(patch("<s><m></m ></s>", string("/s/m"), "y")).toBe("<s><m>y</m ></s>");
    expect(patch("<s><m/></s>", string("/s/m"), "")).toBe("<s><m/></s>");
    expect(patch("<s>x</s>", string("/s"), "y")).toBe("<s>y</s>");
  });
});

describe("breaking out of a value", () => {
  const ATTACKS = [
    ...['x"/><property name="y', "x'/><p a='", "</m>", "</m><m>x", "]]>", "<![CDATA[x]]>", "-->"],
    ...["--", "<!-- x -->", "&amp;", "&", "&#0;", "&x;", "<?x?>", "<!DOCTYPE a>", "%x;", "\\"],
  ];
  it.each(ATTACKS)("writes %j as nothing but its text", (value) => {
    const cases: [string, string][] = [
      ['<s><p name="A" v="1"/><m>1</m></s>', "/s/p[@name=A]/@v"],
      ["<s><p name='A' v='1'/><m>1</m></s>", "/s/p/@v"],
      ["<s><p/><m>1</m><!-- x --></s>", "/s/m"],
      ["<s><p/><m/><!-- x --></s>", "/s/m"],
    ];
    for (const [text, pointer] of cases) {
      const after = patch(text, string(pointer), value);
      if (typeof after !== "string") throw new Error(`refused: ${after.code}`);
      expect(reads(after, [string(pointer)])).toEqual([value]);
      // Put back, the file is the same: nothing else changed.
      expect(patch(after, string(pointer), "1").toString().replace("<m>1</m>", "")).toBe(
        text.replace(/<m>1<\/m>|<m\/>/, ""),
      );
    }
  });

  it.each(["\u0000", "x\ny", "x\ty", "x\ry", "x\u2028", "x\u0085", "\ud800", "\ufffe"])(
    "refuses %j",
    (value) => {
      for (const text of ['<s a="1"/>', "<s a='1'/>"]) {
        expect(patch(text, string("/s/@a"), value)).toEqual({ code: "invalid-value" });
      }
      expect(patch("<s>1</s>", string("/s"), value)).toEqual({ code: "invalid-value" });
    },
  );
});

it("scans a megabyte of anything quickly", () => {
  const size = 1024 * 1024 - 32;
  for (const unit of ["<a>", "<a b=''>", "x", " ", "&amp;", "<!-- -->", "<a", "\n", "<a/>"]) {
    const start = performance.now();
    xmlAdapter.parse(utf8(`<s>${unit.repeat(Math.floor(size / unit.length))}`));
    expect(performance.now() - start, unit).toBeLessThan(3000);
  }
});
