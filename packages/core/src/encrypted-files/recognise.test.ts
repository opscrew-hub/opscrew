import { describe, expect, it } from "vitest";
import {
  ageArmor,
  dotenvxFile,
  dotenvxValue,
  gitCryptBlob,
  openPgpMessage,
  sopsDotenv,
  sopsSection,
  sopsValue,
  sopsYaml,
} from "./fixtures";
import { shownValueName } from "./names";
import { encryptedFile, isEncryptedValue, recoveryCopyProblem } from "./recognise";

const enc = sopsValue("one");
const plainOf = (path: string, text: string) =>
  encryptedFile(path, text)?.plain.map(({ name, line, onPurpose }) => [name, line, onPurpose]);

describe("isEncryptedValue", () => {
  it("takes whole values of SOPS and dotenvx only", () => {
    expect(isEncryptedValue(enc)).toBe(true);
    expect(isEncryptedValue(sopsValue("two", "int"))).toBe(true);
    expect(isEncryptedValue(dotenvxValue("one"))).toBe(true);
    for (const value of [
      "",
      "hunter-two",
      `${enc}x`,
      `x${enc}`,
      enc.replace(/,tag:[^,]+/, ""),
      "ENC[AES256_GCM,plain words]",
      "encrypted:hunter",
      `encrypted:${"plain words ".repeat(20)}`,
      `${dotenvxValue("one")} and more`,
    ]) {
      expect(isEncryptedValue(value), value).toBe(false);
    }
  });
});

describe("SOPS", () => {
  it("reads a dotenv file's names, under any name", () => {
    const text = sopsDotenv({ DATABASE_URL: enc, API_KEY: sopsValue("two"), EMPTY: "" });
    for (const path of [".env", ".env.production", "config/prod.env", "deploy/settings"]) {
      expect(encryptedFile(path, text), path).toEqual({
        tool: "SOPS",
        format: "dotenv",
        names: ["DATABASE_URL", "API_KEY", "EMPTY"],
        plain: [],
      });
    }
  });

  it("names the plain values of a dotenv file, and what comments hold", () => {
    const text = `# OLD_KEY=was-here\n#${sopsValue("note", "comment")}\n${sopsDotenv({
      DATABASE_URL: enc,
      ADDED: "later",
      QUOTED: '"later too"',
      HASH: "#not-a-comment",
    })}just words\n`;
    expect(encryptedFile(".env", text)?.plain).toEqual([
      { name: "ADDED", value: "later", line: 4, onPurpose: false },
      { name: "QUOTED", value: "later too", line: 5, onPurpose: false },
      { name: "HASH", value: "#not-a-comment", line: 6, onPurpose: false },
      { name: "", value: "just words", line: text.split("\n").length - 1, onPurpose: false },
      { name: "OLD_KEY", value: "was-here", line: 1, onPurpose: true },
    ]);
  });

  it("reads YAML with lists, blocks and nested names", () => {
    const text = sopsYaml([
      `#${sopsValue("note", "comment")}`,
      "db:",
      `    password: ${enc}`,
      `    port: ${sopsValue("port", "int")}`,
      "    nothing: null",
      `    "quoted name": '${enc}'`,
      "hosts:",
      `    - ${enc}`,
      `    - name: ${enc}`,
      `      url: ${enc}`,
      "same_column:",
      `- ${enc}`,
      `- ${enc}`,
      `last: ${enc}`,
    ]);
    const file = encryptedFile("secrets.yaml", text);
    expect(file).toEqual({
      tool: "SOPS",
      format: "yaml",
      names: [
        "db.password",
        "db.port",
        "db.nothing",
        "db.quoted name",
        "hosts.0",
        "hosts.1.name",
        "hosts.1.url",
        "same_column.0",
        "same_column.1",
        "last",
      ],
      plain: [],
    });
    expect(encryptedFile("secrets/prod", text)).toEqual(file);
  });

  it("names every plain value of a YAML file, however it is written", () => {
    const lines = [
      `password: ${enc}`,
      "port: 5432",
      "block: |",
      "  two",
      "  lines",
      "list: [a, b]",
      "tokens:",
      "  - first",
      `after: ${enc}`,
      "# old_password: gone",
    ];
    expect(plainOf("a.yaml", sopsYaml(lines))).toEqual([
      ["port", 2, false],
      ["block", 3, false],
      ["list", 6, false],
      ["tokens.0", 8, false],
    ]);
  });

  it("reads JSON, also on one line, and both values of a name that is there twice", () => {
    const text = JSON.stringify({ a: { b: enc, c: [enc, enc] }, none: null, sops: sopsSection() });
    expect(encryptedFile("secrets.json", text)).toEqual({
      tool: "SOPS",
      format: "json",
      names: ["a.b", "a.c.0", "a.c.1", "none"],
      plain: [],
    });
    const twice = JSON.stringify({ a: enc, port: 1, sops: sopsSection() }, null, 2);
    expect(plainOf("x.json", twice.replace("{", '{\n  "a": "shadowed",'))).toEqual([
      ["a", 2, false],
      ["port", 4, false],
    ]);
  });

  it("reads INI", () => {
    const fields = sopsDotenv({}).replace(/^sops_([^=]+)=/gm, "$1 = ");
    const text = `top = ${enc}\n[db]\npassword = ${enc}\nport = 5432\n\n[sops]\n${fields}`;
    expect(encryptedFile("app.ini", text)).toMatchObject({
      tool: "SOPS",
      format: "ini",
      names: ["top", "db.password", "db.port"],
      plain: [{ name: "db.port", value: "5432", line: 4 }],
    });
  });

  it("says that a wrapped file's names can't be read", () => {
    const text = JSON.stringify({ data: enc, sops: sopsSection() });
    expect(encryptedFile(".env.production", text)).toEqual({ tool: "SOPS", names: [], plain: [] });
  });

  it("knows the values its settings leave plain", () => {
    const suffix = sopsDotenv({ KEY: enc, REGION_unencrypted: "eu", OTHER: "x" });
    expect(plainOf(".env", suffix)).toEqual([
      ["REGION_unencrypted", 2, true],
      ["OTHER", 3, false],
    ]);
    const regex = sopsYaml(
      ["public_part:", "  port: 1", "region: eu", `key: ${enc}`],
      ["    unencrypted_regex: ^public_"],
    );
    expect(plainOf("a.yaml", regex)).toEqual([
      ["public_part.port", 2, true],
      ["region", 3, false],
    ]);
  });

  it("takes what encrypted_regex and encrypted_suffix leave out for plain on purpose", () => {
    const lines = ["kind: Secret", "data:", "  password: added", `  token: ${enc}`];
    const regex = sopsYaml(lines, ["    encrypted_regex: ^(data|stringData)$"]);
    expect(plainOf("a.yaml", regex)).toEqual([
      ["kind", 1, true],
      ["data.password", 3, false],
    ]);
    const text = JSON.stringify({
      port: 1,
      key_secret: "added",
      sops: sopsSection({ unencrypted_suffix: undefined, encrypted_suffix: "_secret" }),
    });
    expect(plainOf("a.json", text)).toEqual([
      ["port", 1, true],
      ["key_secret", 1, false],
    ]);
    expect(encryptedFile("a.yaml", regex)?.unread).toBeUndefined();
  });

  it("names a setting it can't read, and takes no value for plain on purpose by it", () => {
    const slow = "a".repeat(40);
    for (const [setting, pattern] of [
      ["encrypted_regex", "(data"],
      ["encrypted_regex", "(?i)data"],
      ["encrypted_regex", "[[:alpha:]]"],
      ["encrypted_regex", "'it''s'"],
      ["encrypted_regex", "^(a+)+$"],
      ["unencrypted_regex", "(?P<x>public)"],
      ["encrypted_suffix", '"\\x5f"'],
    ] as const) {
      const text = sopsYaml(["public: 1", `${slow}_: ${enc}`], [`    ${setting}: ${pattern}`]);
      expect(encryptedFile("a.yaml", text)?.unread, pattern).toBe(setting);
      expect(plainOf("a.yaml", text), pattern).toEqual([["public", 1, false]]);
    }
    const twice = sopsYaml([`a: ${enc}`], ["    encrypted_regex: ^a", "      |^b"]);
    expect(encryptedFile("a.yaml", twice)?.unread).toBe("encrypted_regex");
  });

  it("says when what it writes about its keys is damaged or missing", () => {
    for (const text of [
      sopsDotenv({ KEY: enc }, { sops_mac: "gone" }),
      sopsDotenv({ KEY: enc }, { sops_note: "hidden" }),
      sopsDotenv({ KEY: enc }, { sops_age__list_0__map_enc: "not a key" }),
      sopsDotenv({ KEY: enc }).replace(/^sops_version.*\n/m, ""),
      `KEY=${enc}\n`,
    ]) {
      expect(encryptedFile(".env", text)?.damage).toMatch(/what SOPS writes about its keys/);
    }
    expect(encryptedFile("a.json", `{"KEY": "${enc}", "sops": {`)?.damage).toBe(
      "it isn't valid JSON",
    );
  });

  it("follows no setting of a file whose keys part is damaged or made up", () => {
    const text = sopsDotenv(
      { KEY: enc, DB_PASSWORD: "hunter", REGION_unencrypted: "eu" },
      { sops_mac: "gone", sops_encrypted_regex: "(" },
    );
    expect(plainOf(".env", text)).toEqual([
      ["DB_PASSWORD", 2, false],
      ["REGION_unencrypted", 3, false],
    ]);
    expect(encryptedFile(".env", text)?.unread).toBeUndefined();
    const made = `# encrypted: yes\nDB_PASSWORD=hunter\nsops_version=3.9.0\nsops_encrypted_regex=^x\n`;
    expect(encryptedFile(".env", made)?.damage).toBeDefined();
    expect(plainOf(".env", made)).toEqual([["DB_PASSWORD", 2, false]]);
  });

  it("takes keys of every kind", () => {
    const kms = [{ arn: "arn:aws:kms:x", context: { App: "shop" }, created_at: "", enc: "AQIC==" }];
    const pgp = [
      {
        created_at: "2026-12-01T10:00:00Z",
        enc: "-----BEGIN PGP MESSAGE-----\n\nhQIM\n=abcd\n-----END PGP MESSAGE-----",
        fp: "0A",
      },
    ];
    for (const more of [
      { age: null, kms, pgp: [] },
      { age: [], pgp },
      { age: undefined, key_groups: [{ hc_vault: [], pgp }], shamir_threshold: 1 },
    ]) {
      const text = JSON.stringify({ a: enc, sops: sopsSection(more) });
      expect(encryptedFile("a.json", text)?.damage, text).toBeUndefined();
    }
  });
});

describe("dotenvx", () => {
  const value = dotenvxValue("one");

  it("reads the names, without its own", () => {
    const text = dotenvxFile([`DATABASE_URL="${value}"`, `API_KEY=${value}`, 'EMPTY=""']);
    expect(encryptedFile(".env.production", text)).toEqual({
      tool: "dotenvx",
      format: "dotenv",
      names: ["DATABASE_URL", "API_KEY", "EMPTY"],
      plain: [],
    });
    expect(encryptedFile("settings", text)?.tool).toBe("dotenvx");
    // The public key can be kept elsewhere.
    expect(encryptedFile(".env", `KEY=${value}\n`)).toEqual({
      tool: "dotenvx",
      format: "dotenv",
      names: ["KEY"],
      plain: [],
    });
  });

  it("names the plain values, with those it leaves plain on purpose", () => {
    const text = dotenvxFile([
      `KEY="${value}"`,
      "ADDED=later",
      "REGION_PLAIN=eu",
      "CUT=encrypted:BASE",
      'MANY="two',
      'lines"',
      "LAST=x",
    ]);
    expect(plainOf(".env", text)).toEqual([
      ["ADDED", 9, false],
      ["REGION_PLAIN", 10, true],
      ["CUT", 11, false],
      ["MANY", 12, false],
      ["LAST", 14, false],
    ]);
  });

  it("says when a file with plain values has no public key", () => {
    const file = encryptedFile(".env", `KEY=${value}\nDB_PASSWORD=hunter\n`);
    expect(file?.damage).toBe("its public key is missing");
    expect(encryptedFile(".env", `KEY=${value}\nREGION_PLAIN=eu\n`)?.damage).toBeUndefined();
  });

  it("says when the public key is damaged, and leaves a file it didn't encrypt alone", () => {
    const text = dotenvxFile([`KEY="${value}"`]);
    expect(encryptedFile(".env", text.replace(/"02.{9}/, '"02'))?.damage).toBe(
      "its public key is damaged",
    );
    expect(encryptedFile(".env", dotenvxFile(["KEY=plain"]))).toBeUndefined();
  });
});

describe("files encrypted as a whole", () => {
  const read = (bytes: Buffer) => bytes.toString("utf8");

  it("tells a git-crypt blob from another binary by its first bytes", () => {
    const blob = gitCryptBlob();
    expect(encryptedFile("conf/keys.yaml", read(blob))).toEqual({
      tool: "git-crypt",
      names: [],
      plain: [],
    });
    expect(encryptedFile("conf/keys.yaml", read(blob.subarray(1)))).toBeUndefined();
    expect(encryptedFile("a.bin", read(Buffer.from([0, 1, 2, 0, 3])))).toBeUndefined();
    expect(encryptedFile("conf/keys.yaml", read(blob.subarray(0, 10)))?.damage).toBeDefined();
  });

  it("recognises age, binary and armored", () => {
    const armored = ageArmor("file");
    expect(encryptedFile("backup", armored)).toEqual({ tool: "age", names: [], plain: [] });
    expect(encryptedFile("backup", armored.replaceAll("\n", "\r\n"))?.damage).toBeUndefined();
    expect(encryptedFile("backup", armored.slice(0, 90))?.damage).toBeDefined();
    expect(encryptedFile("backup", `${armored}KEY=plain\n`)?.damage).toBeDefined();
    const header = "age-encryption.org/v1\n-> X25519 abc\ndef\n--- ghi\n";
    expect(encryptedFile("a.age", `${header}\ufffd\ufffd`)).toMatchObject({ tool: "age" });
    expect(encryptedFile("a.age", header.slice(0, 30))?.damage).toBeDefined();
  });

  it("recognises git-secret's files, but not a plain one with their name", () => {
    expect(encryptedFile("keys.json.secret", read(openPgpMessage()))?.tool).toBe("git-secret");
    const armored = "-----BEGIN PGP MESSAGE-----\n\nhQIM\n=abcd\n-----END PGP MESSAGE-----\n";
    expect(encryptedFile("keys.json.secret", armored)).toEqual({
      tool: "git-secret",
      names: [],
      plain: [],
    });
    const version = armored.replace("\n\n", "\nVersion: GnuPG v2\n\n");
    expect(encryptedFile("keys.json.secret", version)?.damage).toBeUndefined();
    expect(encryptedFile("keys.json.secret", armored.slice(0, 40))?.damage).toBeDefined();
    const filled = armored.replace("hQIM", "DB_PASSWORD= hunter");
    expect(encryptedFile("keys.json.secret", filled)?.damage).toBeDefined();
    expect(encryptedFile("keys.json.secret", '{"key": "plain"}')).toBeUndefined();
  });
});

it("reads a name such as config.env.ts by the format at its end", () => {
  const code = `export const key = "${dotenvxValue("one")}";\nKEY=${dotenvxValue("one")}\n`;
  expect(encryptedFile("src/config.env.ts", code)).toBeUndefined();
  expect(encryptedFile("src/.env.mjs", code)).toBeUndefined();
  const yaml = sopsYaml([`password: ${enc}`]);
  expect(encryptedFile("secrets.env.yaml", yaml)).toMatchObject({
    format: "yaml",
    names: ["password"],
  });
  for (const path of [".env.local", "prod.env.enc", ".env-prod"]) {
    expect(encryptedFile(path, sopsDotenv({ KEY: enc }))?.format, path).toBe("dotenv");
  }
});

describe("a large file made to take long", () => {
  const many = (line: string, count = 200_000) => `${line}\n`.repeat(count);
  // Each of these took minutes, or all memory, when something was read again for every line.
  it.each([
    ["quotes that open and close", ".env", `KEY=${enc}\n${many(`A="x\nB='y`, 100_000)}`],
    ["one quote that never closes", ".env", `KEY=${enc}\nB="x\n${many("A='x'")}`],
    ["SOPS's own fields", ".env", `KEY=${enc}\nsops_version=1.0.0\n${many("sops_x=1")}`],
    ["an open value over and over", "a.yaml", `k: ${"ENC[AES256_GCM,".repeat(60_000)}\n`],
    [
      "list marks on one line",
      "a.yaml",
      `sops: ${enc}\n${"- ".repeat(200_000)}\n${many("x", 100_000)}`,
    ],
    ["names on one line", "a.yaml", `sops: ${enc}\n${"a: ".repeat(200_000)}\u2028z\n`],
    ["comments on one line", "a.yaml", `sops: ${enc}\nk: a${" #".repeat(200_000)}\u2028z\n`],
    [
      "lists in lists",
      "a.json",
      `{"k":"${enc}","l":${"[".repeat(100_000)}${"1,".repeat(100_000)}1${"]".repeat(100_000)}}`,
    ],
    [
      "values below a long name",
      "a.json",
      `{"sops":{"version":"1"},"k":"${enc}","${"n".repeat(300_000)}":[${"1,".repeat(100_000)}1]}`,
    ],
    ["a document", "notes.txt", `Words.\n${many(`A="${enc}`)}`],
  ])("%s", { timeout: 60_000 }, (_what, path, text) => {
    const started = performance.now();
    encryptedFile(path, text);
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

it("leaves documents, code and ordinary files that show an example alone", () => {
  const yaml = sopsYaml([`password: ${enc}`]);
  const fenced = `Encrypt it:\n\n\`\`\`yaml\n${yaml}\`\`\`\n`;
  expect(encryptedFile("docs/secrets.md", fenced)).toBeUndefined();
  expect(encryptedFile("src/x.test.ts", `const a = \`\n${yaml}\`;\n`)).toBeUndefined();
  expect(encryptedFile("values.yaml", `copied: ${enc}\nport: 80\n`)).toBeUndefined();
  expect(encryptedFile("notes.toml", 'hash = "encrypted:abc"\n')).toBeUndefined();
  expect(encryptedFile(".env", "KEY=value\n")).toBeUndefined();
  expect(encryptedFile(".env", "MODE=encrypted:yes\nKEY=value\n")).toBeUndefined();
  expect(encryptedFile(".env.example", "DOTENV_PUBLIC_KEY=\nKEY=\n")).toBeUndefined();
});

it("shows a name without what could change a terminal", () => {
  expect(shownValueName("db.password")).toBe("db.password");
  expect(shownValueName("a\u001b[2K\n\u202eb")).toBe("a?[2K??b");
});

it("holds a recovery copy to more than any other file", () => {
  const copy = (values: object, more: Record<string, unknown> = {}) =>
    JSON.stringify({ ...values, sops: sopsSection(more) });
  expect(
    recoveryCopyProblem(copy({ files: { "home/deploy_key": enc }, EMPTY: "" })),
  ).toBeUndefined();
  expect(recoveryCopyProblem(copy({ PORT_unencrypted: 1 }))).toBe(
    'the value of "PORT_unencrypted"',
  );
  expect(recoveryCopyProblem(copy({ NONE: null }))).toBe('the value of "NONE"');
  expect(recoveryCopyProblem(copy({}, { unencrypted_regex: "x" }))).toMatch(/its "sops" part/);
});
