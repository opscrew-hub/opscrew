import { existsSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import {
  ageArmor,
  dotenvxFile,
  dotenvxValue,
  fakeSecret,
  gitCryptBlob,
  openPgpMessage,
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
import { ciphertextLines, encryptedSpans } from "./encrypted";
import { applyIgnores } from "./ignore";
import { openedByGitCrypt } from "./opened";
import { runScan } from "./run";
import { contextFor, gitIn, gitRunner, isolatedGit, keys, noFetch } from "./test-utils";

const PLAIN = "secrets/plain-in-encrypted-file";
const ON_PURPOSE = "secrets/plain-on-purpose-in-encrypted-file";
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
        .filter(({ ruleId }) => ruleId === ON_PURPOSE)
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
        .filter(({ ruleId }) => ruleId === PLAIN || ruleId === ON_PURPOSE)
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

  it("lets opscrew/scan.yaml leave out what is plain on purpose, and nothing else", () => {
    const kept = (values: Record<string, string>) =>
      applyIgnores(
        findSecrets(".env", sopsDotenv({ A: enc, ...values })),
        [{ paths: [".env"], reason: "settings" }],
        (shown) => shown,
      ).findings.map(({ ruleId }) => ruleId);
    const token = fakeSecret("github-token");
    expect(kept({ PUBLIC_TOKEN_unencrypted: "on" })).toEqual([]);
    expect(kept({ PUBLIC_TOKEN_unencrypted: token })).toEqual(["secrets/github-token"]);
    expect(kept({ PORT: "80" })).toEqual([PLAIN]);
    // One finding for the file, with a value nobody left plain on purpose in it.
    expect(kept({ PUBLIC_TOKEN_unencrypted: "on", PORT: "80" })).toEqual([PLAIN]);

    // Nor can OpsCrew tell by a setting it can't read, so there the user may.
    const manifest = sopsYaml(
      ["kind: Secret", "data:", `  token: ${enc}`],
      ["    encrypted_regex: (?i)^data$"],
    );
    const found = findSecrets("k8s.yaml", manifest);
    expect(found.map(({ ruleId }) => ruleId)).toEqual([ON_PURPOSE]);
    const ignores = [{ paths: ["k8s.yaml"], reason: "no secret" }];
    expect(applyIgnores(found, ignores, (shown) => shown).findings).toEqual([]);
  });

  it("reports a committed .env as before when what encrypted it is damaged or made up", async () => {
    const env = async (text: string) =>
      (await scan({ ".env": text }))
        .filter(({ file }) => file === ".env")
        .map(({ ruleId, severity, evidence }) => [ruleId, severity, evidence]);
    const committed = "secrets/committed-env";
    const made = "# encrypted: yes\nDB_PASSWORD=hunter\nsops_version=3.9.0\n";
    expect(await env(made)).toEqual([[committed, "critical", "DB_PASSWORD, sops_version"]]);
    for (const value of [enc, dotenvx]) {
      expect(await env(`KEY=${value}\nDB_PASSWORD=hunter\n`)).toEqual([
        [committed, "critical", "DB_PASSWORD"],
      ]);
    }
    const damaged = sopsDotenv({ KEY: enc, DB_PASSWORD: "hunter" }, { sops_mac: "gone" });
    expect((await env(damaged))[0]?.slice(0, 2)).toEqual([committed, "critical"]);
  });
});

describe("files git-crypt opened on this computer (116)", () => {
  const OPEN = "config/git-crypt-file-open";
  const attributes = ".env filter=git-crypt diff=git-crypt\nconf/** filter=git-crypt\n";
  const ignored = { ".gitignore": "node_modules\n" };
  /** What `git-crypt init` sets; there is no git-crypt here, so nothing may run it. */
  const configured = (clean = '"git-crypt" clean', filter = "git-crypt") => [
    ["config", `filter.${filter}.clean`, clean],
    ["config", `filter.${filter}.required`, "true"],
  ];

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

  it("lists each that is open once, and reports none of its secrets as committed", async () => {
    const token = fakeSecret("github-token");
    const findings = await scanOpened(
      {
        ".gitattributes": attributes,
        ".env": gitCryptBlob(),
        "conf/a.yaml": gitCryptBlob("a"),
        "conf/b.yaml": gitCryptBlob("b"),
      },
      {
        ".env": `A_TOKEN=${token}\nDB_PASSWORD=hunter\n`,
        "conf/a.yaml": `token: ${token}\nother: ${fakeSecret("github-token")}\n`,
        "conf/b.yaml": "port: 80\n",
      },
      ...configured('"/usr/local/bin/git-crypt" clean'),
    );
    expect(findings.map(({ ruleId, severity, evidence }) => [ruleId, severity, evidence])).toEqual([
      [OPEN, "info", ".env, conf/a.yaml, conf/b.yaml"],
    ]);
    expect(JSON.stringify(findings)).not.toContain(token);
  });

  it("names the file when it is the only one, also with a key of its own", async () => {
    const findings = await scanOpened(
      { ".gitattributes": ".env filter=git-crypt-ops\n", ".env": gitCryptBlob() },
      { ".env": "DB_PASSWORD=hunter\n" },
      ...configured('"git-crypt" clean --key-name=ops', "git-crypt-ops"),
    );
    expect(keys(findings)).toEqual([`${OPEN}@.env:`]);
  });

  it("reports the secrets unless Git is set to encrypt the file again with git-crypt", async () => {
    const rules = async (...commands: string[][]) =>
      (
        await scanOpened(
          { ".gitattributes": attributes, ".env": gitCryptBlob() },
          { ".env": "DB_PASSWORD=hunter\n" },
          ...commands,
        )
      )
        .map(({ ruleId }) => ruleId)
        .sort();
    const reported = ["config/env-not-gitignored", "secrets/committed-env"];
    const [clean = [], required = []] = configured();
    // A clone where git-crypt was never set up: the next commit would hold the plain text.
    expect(await rules()).toEqual(reported);
    // Git commits the plain text when git-crypt can't run.
    expect(await rules(clean)).toEqual(reported);
    for (const command of [
      "cat",
      '"git-crypt" smudge',
      '"git-crypt" clean --key-name=ops',
      '"git-crypt" clean; cat',
      '"$(cat x)/git-crypt" clean',
      '"not-git-crypt" clean',
    ]) {
      expect(await rules(["config", "filter.git-crypt.clean", command], required)).toEqual(
        reported,
      );
    }
    expect(await rules(clean, required)).toEqual([OPEN]);
  });

  it.runIf(process.platform !== "win32")("starts no program the repository names", async () => {
    const root = await tempDir("opscrew-planted-");
    const marker = path.join(root, "started");
    const program = path.join(root, "git-crypt");
    await writeFile(program, `#!/bin/sh\ntouch '${marker}'\n`);
    await chmod(program, 0o755);
    await writeFile(path.join(root, ".gitattributes"), attributes);
    await writeFile(path.join(root, ".env"), gitCryptBlob());
    await gitIn(root, root, ["init", "-q"], ["add", ".env"], ["commit", "-qm", "first"]);
    await writeFile(path.join(root, ".env"), "DB_PASSWORD=hunter\n");
    await gitIn(
      root,
      root,
      ...configured(`"${program}" clean`),
      ["config", "filter.git-crypt.smudge", `"${program}" smudge`],
      ["config", "diff.git-crypt.textconv", `"${program}" diff`],
      ["config", "core.fsmonitor", program],
    );
    const opened = await openedByGitCrypt({ rootDir: root, runner: isolatedGit(root) }, [".env"]);
    expect([...opened]).toEqual([".env"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("reports one that Git holds in plain, or can't show, as before", async () => {
    const env = "DB_PASSWORD=hunter\n";
    const rules = async (
      before: Record<string, string | Buffer>,
      after: Record<string, string | Buffer>,
      ...commands: string[][]
    ) =>
      (await scanOpened(before, after, ...commands, ...configured()))
        .map(({ ruleId }) => ruleId)
        .sort();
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
    expect([1, 2, 3, 4, 5, 6, 9].map(ciphertextLines("a.txt", text))).toEqual([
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

  it("takes only base64 for ciphertext in a file that is encrypted as a whole", () => {
    const token = fakeSecret("generic-password");
    const armored = `-----BEGIN PGP MESSAGE-----\nComment: ${token}\n\nhQIM\n=abcd\n-----END PGP MESSAGE-----\n`;
    expect([2, 4].map(ciphertextLines("a.secret", armored))).toEqual([false, true]);
    const filled = armored.replace("hQIM", `DB_PASSWORD= ${token}`);
    expect(ciphertextLines("a.secret", filled)(4)).toBe(false);
    const message = `${openPgpMessage().toString("utf8")}\nDB_PASSWORD=${token}\n`;
    const last = message.split(/\r?\n/).length - 1;
    expect(ciphertextLines("a.secret", message)(last)).toBe(false);
    const age = `age-encryption.org/v1\n-> X25519 abc\ndef\n--- ghi\nDB_PASSWORD=${token}\n`;
    expect(ciphertextLines("a.age", age)(5)).toBe(false);
  });

  it("answers for every line of a large crafted file in reasonable time", {
    timeout: 60_000,
  }, () => {
    const count = 20_000;
    const open = "ENC[AES256_GCM,".repeat(40_000);
    const text = `${`KEY=${enc}${" ".repeat(40)}!\n`.repeat(count)}${open}\nk="${enc}${" ".repeat(100_000)}!\n`;
    const started = performance.now();
    const holds = ciphertextLines(".env", text);
    let found = 0;
    for (let line = 1; line <= count + 2; line++) if (holds(line)) found++;
    expect(found).toBe(0);
    expect(performance.now() - started).toBeLessThan(20_000);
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
