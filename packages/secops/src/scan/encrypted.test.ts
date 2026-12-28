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
import { runScan } from "./run";
import { contextFor, gitIn, gitRunner, isolatedGit, keys, noFetch } from "./test-utils";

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

  it("follows encrypted_regex, and reports a file whose setting it can't read", () => {
    const secret = fakeSecret("generic-password");
    const found = (pattern: string, ...lines: string[]) =>
      findSecrets("k8s.yaml", sopsYaml(lines, [`    encrypted_regex: ${pattern}`]))
        .filter(({ ruleId }) => ruleId === PLAIN)
        .map(({ evidence, line }) => [evidence, line]);
    const manifest = ["kind: Secret", "data:", `  token: ${enc}`];
    expect(found("^(data|stringData)$", ...manifest)).toEqual([]);
    expect(found("^data$", ...manifest, "  added: later-on")).toEqual([['"data.added"', 4]]);
    // Plain by the pattern, and yet a secret.
    expect(found("^data$", ...manifest, `db_password: ${secret}`)).toEqual([['"db_password"', 4]]);
    expect(found("(data", ...manifest)).toEqual([['"kind"', 1]]);
    expect(found("(data", `token: ${enc}`)).toEqual([["encrypted_regex", undefined]]);
    const token = fakeSecret("github-token");
    const text = sopsYaml([`note: ${token}`, `data: ${enc}`], ["    encrypted_regex: ^data$"]);
    expect(findSecrets("k8s.yaml", text).map(({ ruleId }) => ruleId)).toContain(
      "secrets/github-token",
    );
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

describe("files git-crypt opened on this computer (116)", () => {
  const OPEN = "config/git-crypt-file-open";
  const attributes = ".env filter=git-crypt diff=git-crypt\nconf/** filter=git-crypt\n";
  const ignored = { ".gitignore": "node_modules\n" };

  /** The findings of a scan of `after` on disk, with `before` committed. */
  async function scanOpened(
    before: Record<string, string | Buffer>,
    after: Record<string, string | Buffer>,
    ...commands: string[][]
  ) {
    const root = await tempDir("opscrew-opened-");
    const put = async (files: Record<string, string | Buffer>) => {
      for (const [file, content] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), content);
      }
    };
    await put({ ...ignored, ...before });
    await gitIn(root, root, ["init", "-q"], ["add", "."], ["commit", "-qm", "first"]);
    await put(after);
    await gitIn(root, root, ...commands);
    const { findings } = await runScan(root, {
      offline: true,
      fetch: noFetch,
      runner: isolatedGit(root),
      scanners: [createSecretsScanner(), createConfigScanner()],
      version: "0.0.0",
    });
    return findings;
  }

  it("says once that each is open, and reports none of its secrets as committed", async () => {
    const token = fakeSecret("github-token");
    const findings = await scanOpened(
      { ".gitattributes": attributes, ".env": gitCryptBlob(), "conf/a.yaml": gitCryptBlob("a") },
      {
        ".env": `A_TOKEN=${token}\nDB_PASSWORD=hunter\n`,
        "conf/a.yaml": `token: ${token}\nother: ${fakeSecret("github-token")}\n`,
      },
    );
    expect(keys(findings)).toEqual([`${OPEN}@.env:`, `${OPEN}@conf/a.yaml:`]);
    expect(findings.every(({ severity }) => severity === "info")).toBe(true);
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it("reports one that Git holds in plain, or can't show, as before", async () => {
    const env = "DB_PASSWORD=hunter\n";
    const rules = async (...input: Parameters<typeof scanOpened>) =>
      (await scanOpened(...input)).map(({ ruleId }) => ruleId).sort();
    const reported = ["config/env-not-gitignored", "secrets/committed-env"];
    // Committed before git-crypt was set up.
    expect(await rules({ ".gitattributes": attributes, ".env": env }, {})).toEqual(reported);
    // Encrypted in the last commit, and staged in plain for the next.
    expect(
      await rules({ ".gitattributes": attributes, ".env": gitCryptBlob() }, { ".env": env }, [
        "add",
        ".env",
      ]),
    ).toEqual(reported);
    // Never committed.
    expect(await rules({ ".gitattributes": attributes }, { ".env": env }, ["add", ".env"])).toEqual(
      reported,
    );
    // No longer set for git-crypt.
    expect(await rules({ ".env": gitCryptBlob() }, { ".env": env })).toEqual(reported);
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
