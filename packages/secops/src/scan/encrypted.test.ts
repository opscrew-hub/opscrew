import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import {
  ageArmor,
  dotenvxFile,
  dotenvxValue,
  fakeSecret,
  gitCryptBlob,
  sopsDotenv,
  sopsSection,
  sopsValue,
  sopsYaml,
  tempDir,
} from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { createGitleaksScanner } from "../external/gitleaks";
import { createConfigScanner } from "../rules/config";
import { createSecretsScanner, findSecrets } from "../rules/secrets";
import { encryptedSpans, isCiphertextLine } from "./encrypted";
import { applyIgnores } from "./ignore";
import { contextFor, gitRunner, keys } from "./test-utils";

const PLAIN = "secrets/plain-in-encrypted-file";
const enc = sopsValue("one");
const dotenvx = dotenvxValue("one");

/** A project of `files`, all of them in Git. */
async function project(files: Record<string, string | Buffer>, runner?: CommandRunner) {
  const root = await tempDir("opscrew-encrypted-");
  await mkdir(path.join(root, ".git"));
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), content);
  }
  return contextFor(root, runner ?? gitRunner(Object.keys(files)));
}

async function scan(files: Record<string, string | Buffer>) {
  const context = await project(files);
  return [
    ...(await createSecretsScanner().scan(context)),
    ...(await createConfigScanner().scan(context)),
  ];
}

describe("encrypted files in a scan (116)", () => {
  it("finds nothing in files whose every value is encrypted", async () => {
    const findings = await scan({
      ".env": sopsDotenv({ DB_PASSWORD: enc, API_KEY: sopsValue("two"), EMPTY: "" }),
      ".env.production": dotenvxFile([`API_TOKEN="${dotenvx}"`, `DB_PASSWORD=${dotenvx}`]),
      ".env.staging": gitCryptBlob(),
      "secrets.yaml": sopsYaml([`db_password: "${enc}"`, `api_token: ${enc}`]),
      "secrets.json": JSON.stringify({ client_secret: enc, sops: sopsSection() }, null, 2),
      "backup.age": ageArmor("file"),
      // A copied value, in a file that isn't encrypted.
      "values.yaml": `auth_token: "${enc}"\napi_key: ${dotenvx}\n`,
    });
    expect(keys(findings)).toEqual([]);
  });

  it("names each plain value of an encrypted file by file, name and line, never its value", async () => {
    const password = fakeSecret("generic-password");
    const files = {
      ".env": sopsDotenv({ DB_PASSWORD: enc, ADDED: "later-on", ALSO: "x" }),
      ".env.production": dotenvxFile([`API_TOKEN="${dotenvx}"`, "NODE_SETTING=on"]),
      "secrets.yaml": sopsYaml([`a: ${enc}`, "db:", `  password: ${password}`]),
      "secrets.json": JSON.stringify({ a: enc, port: 8042, sops: sopsSection() }, null, 2),
    };
    const findings = (await scan(files)).filter(({ ruleId }) => ruleId === PLAIN);
    expect(findings.map(({ file, line, evidence }) => [file, line, evidence]).sort()).toEqual([
      [".env", 2, '"ADDED", "ALSO"'],
      [".env.production", 9, '"NODE_SETTING"'],
      ["secrets.json", 3, '"port"'],
      ["secrets.yaml", 3, '"db.password"'],
    ]);
    expect(findings[0]?.title).toContain("Plain text in a file encrypted with");
    const shown = JSON.stringify(findings);
    for (const value of ["later-on", password, "8042"]) expect(shown).not.toContain(value);
  });

  it("keeps the other findings on a plain value, and adds its own", async () => {
    const token = fakeSecret("github-token");
    const findings = await scan({ ".env": sopsDotenv({ A: enc, TOKEN: token }) });
    expect(keys(findings)).toEqual(["secrets/github-token@.env:2", `${PLAIN}@.env:2`]);
  });

  it("allows a value left plain on purpose until its name or value looks like a secret", () => {
    const random = fakeSecret("generic-password");
    const rules = (text: string) =>
      findSecrets(".env", text)
        .filter(({ ruleId }) => ruleId === PLAIN)
        .map(({ evidence }) => evidence);
    expect(
      rules(sopsDotenv({ A: enc, REGION_unencrypted: "eu", TOKEN_URL_unencrypted: "x" })),
    ).toEqual([]);
    expect(rules(sopsDotenv({ A: enc, DB_PASSWORD_unencrypted: "short" }))).toEqual([
      '"DB_PASSWORD_unencrypted"',
    ]);
    expect(rules(dotenvxFile([`A=${dotenvx}`, "REGION_PLAIN=eu"]))).toEqual([]);
    expect(rules(dotenvxFile([`A=${dotenvx}`, `NOTE_PLAIN=${random}`]))).toEqual(['"NOTE_PLAIN"']);
    // What an earlier version of the file left behind in a comment.
    expect(rules(`# DB_PASSWORD=hunter\n# REGION=eu\n${sopsDotenv({ A: enc })}`)).toEqual([
      '"DB_PASSWORD"',
    ]);
  });

  it("reports the private keys that open such files", () => {
    const hex = "0123456789abcdef".repeat(4);
    const found = (text: string) => findSecrets("notes.txt", text).map(({ ruleId }) => ruleId);
    expect(found(`${fakeSecret("age")}\n`)).toEqual(["secrets/age-private-key"]);
    expect(found(`# created\n${fakeSecret("age-pq")}\n`)).toEqual(["secrets/age-private-key"]);
    expect(found(`DOTENV_PRIVATE_KEY_PRODUCTION="${hex}"\n`)).toEqual([
      "secrets/dotenvx-private-key",
    ]);
    expect(found('DOTENV_PRIVATE_KEY=""\n')).toEqual([]);
  });

  it("still reports a plain .env, and one that dotenvx knows but nobody encrypted", async () => {
    const findings = await scan({ ".env": dotenvxFile(["DB_PASSWORD=hunter"]) });
    expect(keys(findings).map((key) => key.split("@")[0])).toEqual([
      "config/env-not-gitignored",
      "secrets/committed-env",
    ]);
  });

  it("lets opscrew/scan.yaml leave out a setting that may be plain, but no known secret", () => {
    const text = sopsDotenv({ A: enc, PORT: "80", TOKEN: fakeSecret("github-token") });
    const kept = applyIgnores(
      findSecrets(".env", text),
      [{ paths: [".env"], reason: "settings" }],
      (shown) => shown,
    );
    expect(kept.findings.map(({ ruleId }) => ruleId)).toEqual(["secrets/github-token"]);
  });
});

describe("ciphertext in other scanners' findings (116)", () => {
  it("tells a line of ciphertext from one with anything else", () => {
    const text = [
      `KEY=${enc}`,
      `  "key": "${enc}",`,
      `- ${enc}`,
      `export KEY="${dotenvx}"`,
      `KEY=${enc} # left here`,
      "KEY=plain",
    ].join("\n");
    expect([1, 2, 3, 4, 5, 6, 9].map((line) => isCiphertextLine("a.txt", text, line))).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(encryptedSpans(`a ${enc} b`)).toEqual([{ start: 2, end: 2 + enc.length }]);
  });

  it("drops gitleaks' findings on ciphertext, and no other", async () => {
    const files = {
      ".env": sopsDotenv({ API_KEY: enc, PLAIN_KEY: "x" }),
      ".env.production": dotenvxFile([`API_KEY="${dotenvx}"`]),
      "src/a.ts": 'const apiKey = "x";\n',
      "backup.age": ageArmor("file"),
    };
    const at = (File: string, StartLine: number) => ({
      RuleID: "generic-api-key",
      Description: "Generic API Key",
      File,
      StartLine,
      StartColumn: 1,
      Secret: "REDACTED",
    });
    const context = await project(files, {
      run: async (command, args) =>
        command === "git"
          ? gitRunner(Object.keys(files)).run(command, args)
          : {
              exitCode: 0,
              stdout: JSON.stringify([
                at(".env", 1),
                at(".env", 2),
                at(".env", 3),
                at(".env.production", 5),
                at(".env.production", 8),
                at("src/a.ts", 1),
                at("backup.age", 2),
              ]),
              stderr: "",
            },
    });
    const scanner = createGitleaksScanner({ which: () => "/usr/local/bin/gitleaks" });
    expect(keys(await scanner.scan(context))).toEqual([
      "gitleaks/generic-api-key@.env:2",
      "gitleaks/generic-api-key@src/a.ts:1",
    ]);
  });
});
