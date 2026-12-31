import { readFileSync } from "node:fs";
import { CLOUD_PROVIDER_DECLARATIONS } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REDACTION_RULES,
  maskSecret,
  Redactor,
  redactDeep,
  registerEnvSecrets,
  replaceNames,
  shannonEntropy,
  TOKEN_PATTERNS,
} from "./redact";
import { expandFakeSecrets, fakePpk, fakeSecret, fakeToken } from "./testing";

// No secret-shaped literal may live on disk (GitHub push protection). Every secret-like value in
// this file is assembled at runtime from harmless pieces or generated with `fakeSecret()`.
const F = "FAKE";
const fake = (prefix: string, body: string) => `${prefix}${body}`;
const GITHUB = fake("ghp_", `${F.repeat(8)}0000`);
const ANTHROPIC = fake("sk-ant-api03-", F.repeat(10));
const PRIVATE_KEY = ["PRIVATE", "KEY"].join(" ");

function pem(type: string, body: readonly string[], eol = "\n"): string {
  const label = type === "" ? PRIVATE_KEY : `${type} ${PRIVATE_KEY}`;
  return [`-----BEGIN ${label}-----`, ...body, `-----END ${label}-----`].join(eol);
}

/** Values for `{{LOCAL:<name>}}` fixture markers: formats `fakeSecret()` does not cover. */
const LOCAL: Record<string, string> = {
  "github-oauth": fake(["gh", "o_"].join(""), F.repeat(9)),
  "github-server": fake(
    ["gh", "s_"].join(""),
    [F, "abcdefghij", F, "abcdefghij", F, "abcd"].join(""),
  ),
  "openai-legacy": fake(["s", "k-"].join(""), F.repeat(12)),
  "aws-temp-key-id": fake(["AS", "IA"].join(""), [F, "0000", F, "0000"].join("")),
  "stripe-test": fake(["sk", "_test_"].join(""), [F, "0000"].join("").repeat(3)),
  "stripe-restricted": fake(["rk", "_live_"].join(""), [F, "1111"].join("").repeat(3)),
  "slack-user": fake(["xo", "xp-"].join(""), [F, "-0000-1111-", F, F].join("")),
  "url-password": [F, "p4ss", "w0rd", "Xq9"].join(""),
  "labelled-client-secret": [F, "cl1ent", "S3cret", "9xQ2mL7"].join(""),
  "labelled-apikey": [F, "8f3k2j", "9d0s7a6q"].join(""),
  "labelled-api-key": [F, "-k3y-", "9xQ2mL7pR4"].join(""),
  "openssh-pem": pem("OPENSSH", [`${F}b3Blbn${F}`, F.repeat(18), `${F.repeat(8)}==`])
    .split("\n")
    .map((line) => `    ${line}`)
    .join("\n"),
  "rsa-pem-escaped": pem("RSA", [`${F}MIIEow${F}`, F.repeat(3)], "\\n"),
};

const MARKER = /\{\{(FAKE|LOCAL):([^}]+)\}\}/g;

/** Expands fixture markers and returns the text plus every secret value that was inserted. */
function expandSample(text: string): { text: string; secrets: string[] } {
  const secrets: string[] = [];
  const expanded = text.replace(MARKER, (marker, scheme: string, name: string) => {
    const value = scheme === "FAKE" ? expandFakeSecrets(marker) : LOCAL[name];
    if (value === undefined) throw new Error(`Unknown fixture marker ${marker}`);
    secrets.push(value);
    return value;
  });
  return { text: expanded, secrets };
}

const fixtures = new URL("../test/fixtures/redaction/", import.meta.url);

function readFixture(name: string): string {
  return readFileSync(new URL(name, fixtures), "utf8");
}

function readSamples(name: string): string[] {
  return readFixture(name)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "" && !line.startsWith("#"));
}

describe("redaction corpus (SC-002)", () => {
  const secrets = readSamples("secrets.txt");
  const benign = readSamples("benign.txt");

  it("has at least 25 secret and 25 benign samples", () => {
    expect(secrets.length).toBeGreaterThanOrEqual(25);
    expect(benign.length).toBeGreaterThanOrEqual(25);
  });

  it.each(secrets)("masks secret sample %s", (sample) => {
    const { text, secrets: values } = expandSample(sample);
    expect(values.length).toBeGreaterThan(0);
    for (const value of values) expect(value).toContain("FAKE");
    const out = new Redactor().redact(text);
    expect(out).toContain("[REDACTED:");
    expect(out).not.toContain("FAKE");
    for (const value of values) expect(out).not.toContain(value);
  });

  it.each(benign)("leaves benign sample unchanged: %s", (sample) => {
    expect(sample).not.toMatch(MARKER);
    expect(new Redactor().redact(sample)).toBe(sample);
  });

  it("masks multi-line PEM private key blocks and keeps the surrounding text", () => {
    const { text, secrets: values } = expandSample(readFixture("private-key-pem.txt"));
    expect(values).toHaveLength(3);
    const out = new Redactor().redact(text);
    expect(out).not.toContain("FAKE");
    expect(out).not.toContain(PRIVATE_KEY);
    expect(out.match(/\[REDACTED:pem-private-key\]/g)).toHaveLength(3);
    expect(out).toContain("host: deploy.example.com");
    expect(out).toContain("cert_path: /etc/ssl/certs/app.crt");
  });

  it("masks a PEM block whose END line was cut off", () => {
    const block = pem("", [F.repeat(4), F.repeat(4)]);
    const truncated = `log start\n${block.slice(0, block.indexOf("-----END"))}`;
    const out = new Redactor().redact(truncated);
    expect(out).toBe("log start\n[REDACTED:pem-private-key]");
  });

  it("masks PEM blocks with CRLF line endings", () => {
    const block = pem("", [F.repeat(4)], "\r\n");
    expect(new Redactor().redact(`a\r\n${block}\r\nb`)).toBe(
      "a\r\n[REDACTED:pem-private-key]\r\nb",
    );
  });
});

describe("PuTTY key files (feature 099)", () => {
  const joins: Array<[string, string]> = [
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["spaces", " "],
    ["a literal \\n", "\\n"],
    ["a literal \\r\\n", "\\r\\n"],
  ];

  it.each(joins)("masks a whole file whose lines are joined with %s", (_, eol) => {
    for (const ppk of [
      fakePpk(),
      fakePpk({ version: 2, type: "ssh-rsa" }),
      fakePpk({ encryption: "aes256-cbc" }),
    ]) {
      const lines = ppk.text.trimEnd().split("\n");
      const out = new Redactor().redact(
        `could not read (${lines.join(eol)}). Nothing was changed.${eol}Next: ${lines.join(eol)}`,
      );
      expect(out).toBe(
        `could not read ([REDACTED:putty-private-key]). Nothing was changed.${eol}Next: [REDACTED:putty-private-key]`,
      );
    }
  });

  it.each(joins)("masks to the end a text joined with %s and cut off before its MAC", (_, eol) => {
    const { text, privateLines } = fakePpk({ type: "ssh-rsa" });
    const joined = text.split("\n").join(eol);
    const inKey = joined.indexOf(privateLines[2] as string) + 20;
    for (const end of [inKey, joined.indexOf("Private-MAC"), joined.indexOf("Private-MAC") + 9]) {
      expect(new Redactor().redact(`log start\n${joined.slice(0, end)}`)).toBe(
        "log start\n[REDACTED:putty-private-key]",
      );
    }
  });

  it("masks the rest of a file whose private lines were masked as registered values", () => {
    const { text, privateLines } = fakePpk();
    const redactor = new Redactor();
    for (const line of privateLines) redactor.addLiteral(line, "ssh-key");
    expect(redactor.redact(text)).toBe("[REDACTED:putty-private-key]\n");
  });

  it("masks a key whose lines each carry a log's long prefix", () => {
    const prefix = `2026-12-23T07:26:14Z ${"container-name-".repeat(8)}| `;
    const { text, privateLines } = fakePpk({ type: "ssh-rsa" });
    const shown = new Redactor().redact(
      text
        .split("\n")
        .map((line) => prefix + line)
        .join("\n"),
    );
    expect(shown).toContain("[REDACTED:putty-private-key]");
    for (const line of privateLines) expect(shown).not.toContain(line);
  });

  it("leaves text that only mentions PuTTY, its header or a .ppk path", () => {
    for (const text of [
      "The PuTTY key file C:\\Users\\me\\server.ppk has a passphrase. Encryption: aes256-cbc.",
      "A PuTTY file starts with PuTTY-User-Key-File-3: and then the key's type. Nothing was changed.",
      "Its first line starts with `PuTTY-User-Key-File-2:` or `PuTTY-User-Key-File-3:`.\nThe rest stays.",
      "Private-MAC: is the last line of a .ppk file",
    ]) {
      expect(new Redactor().redact(text)).toBe(text);
    }
  });

  it("stays linear on repeated and unfinished headers", () => {
    const start = "PuTTY-User-Key-File-3: ";
    const redactor = new Redactor();
    const started = Date.now();
    const headers = start.repeat(50_000);
    expect(redactor.redact(headers)).toBe(headers);
    expect(redactor.redact(`${start}ssh-rsa Encryption: none `.repeat(50_000))).toBe(
      "[REDACTED:putty-private-key]",
    );
    expect(redactor.redact(`${start}x Encryption: ${"Private-MAC ".repeat(100_000)}`)).toBe(
      "[REDACTED:putty-private-key]",
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("redaction output changes only to mask more (ADR 0041 D6)", () => {
  // The golden files were first written by the redactor before the provider patterns moved into
  // the declarations. Since then a line has changed only to mask more: providers.txt's two dash
  // samples (lines 7 and 8) were added with the Google key's dash boundary, and secrets.txt's
  // git remote line masks its whole value once part of it is masked. They hold no secret: every
  // inserted value is masked (checked below).
  const golden = (name: string) => `../test/fixtures/redaction/golden/${name}`;

  it.each(["secrets.txt", "providers.txt"])(
    "redacts every sample of %s as before",
    async (name) => {
      const lines = readSamples(name).map((sample) => {
        const { text, secrets: values } = expandSample(sample);
        const out = new Redactor().redact(text);
        for (const value of values) expect(out, sample).not.toContain(value);
        return out;
      });
      await expect(`${lines.join("\n")}\n`).toMatchFileSnapshot(golden(name));
    },
  );

  it("redacts the private key fixture as before", async () => {
    const { text, secrets: values } = expandSample(readFixture("private-key-pem.txt"));
    const out = new Redactor().redact(text);
    for (const value of values) expect(out).not.toContain(value);
    await expect(out).toMatchFileSnapshot(golden("private-key-pem.txt"));
  });
});

describe("Redactor", () => {
  it("masks a GitHub token, an Anthropic key and a registered literal (US3 scenario 1)", () => {
    const redactor = new Redactor();
    redactor.addLiteral("FAKE-literal-hunter2-value", "HCLOUD_TOKEN");
    const input = `gh=${GITHUB} key=${ANTHROPIC} hc=FAKE-literal-hunter2-value`;
    const out = redactor.redact(input);
    expect(out).toBe(
      "gh=[REDACTED:github-token] key=[REDACTED:anthropic-api-key] hc=[REDACTED:HCLOUD_TOKEN]",
    );
  });

  it.each([
    ["github-token", fake("ghr_", "FAKE".repeat(9))],
    ["github-pat", fake("github_pat_", "FAKE_".repeat(6))],
    ["anthropic-api-key", ANTHROPIC],
    ["openai-api-key", fake("sk-", "FAKE".repeat(12))],
    ["openai-api-key", fake("sk-proj-", "FAKE-".repeat(6))],
    ["aws-access-key-id", fake("AKIA", "FAKE".repeat(4))],
    ["aws-access-key-id", fake("ASIA", "FAKE".repeat(4))],
    ["stripe-secret-key", fake("sk_live_", "FAKE".repeat(6))],
    ["stripe-secret-key", fake("sk_test_", "FAKE".repeat(6))],
    ["stripe-secret-key", fake("rk_live_", "FAKE".repeat(6))],
    ["slack-token", fake("xoxa-", "FAKE-".repeat(4))],
    ["google-api-key", fake("AIza", `${"FAKE".repeat(8)}0_-`)],
    ["tailscale-key", fakeSecret("tailscale-key")],
    ["tailscale-key", fakeSecret("tailscale-key", "api").replace("tskey-auth-", "tskey-api-")],
    [
      "tailscale-key",
      fakeSecret("tailscale-key", "client").replace("tskey-auth-", "tskey-client-"),
    ],
    ["tailscale-key", fakeSecret("headscale-key")],
    ["bitbucket-token", fakeSecret("bitbucket-token")],
    ["jwt", fakeSecret("supabase-anon-jwt")],
  ])("labels %s matches", (id, secret) => {
    expect(new Redactor().redact(`value ${secret} end`)).toBe(`value [REDACTED:${id}] end`);
  });

  it("masks Tailscale and Headscale auth, API and OAuth client keys without false positives", () => {
    const r = new Redactor();
    const auth = fakeSecret("tailscale-key");
    const hs = fakeSecret("headscale-key");
    expect(r.redact(`tailscale up --auth-key=${auth}`)).toBe(
      "tailscale up --auth-key=[REDACTED:tailscale-key]",
    );
    expect(r.redact(`tailscale up --auth-key=${hs}`)).toBe(
      "tailscale up --auth-key=[REDACTED:tailscale-key]",
    );
    const benign = "tskey-auth-short tskey-other-abcdefghijklmnopqrstuvwxyz hskey-auth-short";
    expect(r.redact(benign)).toBe(benign);
  });

  describe("Bitbucket Cloud access tokens (observed ATCTT prefix)", () => {
    const token = fakeSecret("bitbucket-token");
    const masked = "[REDACTED:bitbucket-token]";

    it("redacts standalone and assignment-delimited ATCTT tokens", () => {
      const r = new Redactor();
      expect(r.redact(`BITBUCKET_TOKEN=${token}`)).toBe(`BITBUCKET_TOKEN=${masked}`);
      expect(r.redact(`Authorization: Bearer ${token}`)).toBe(`Authorization: Bearer ${masked}`);
    });

    it("never matches inside base64 strings preceded by + or /, nor retired/non-ATCTT prefixes", () => {
      const r = new Redactor();
      const base64Slash = `YWJjZGVm/${token}`;
      const base64Plus = `YWJjZGVm+${token}`;
      const nonAtctt = token.replace(/^ATCTT/, "ATBBT");
      expect(r.redact(base64Slash)).toBe(base64Slash);
      expect(r.redact(base64Plus)).toBe(base64Plus);
      expect(r.redact(nonAtctt)).toBe(nonAtctt);
    });
  });

  describe("Google API keys (AIza and 35 of [0-9A-Za-z_-])", () => {
    const key = fakeSecret("google-api-key");
    const masked = "[REDACTED:google-api-key]";

    it("masks a key with a dash on either side", () => {
      const r = new Redactor();
      expect(r.redact(`x-${key}`)).toBe(`x-${masked}`);
      expect(r.redact(`${key}-x`)).toBe(`${masked}-x`);
      expect(r.redact(`--key-${key}--`)).toBe(`--key-${masked}--`);
    });

    it("never masks inside a longer token", () => {
      const r = new Redactor();
      for (const text of [`x${key}`, `_${key}`, `${key}x`, `${key}_`, `${key.slice(0, 38)}ab`]) {
        expect(r.redact(text)).toBe(text);
      }
    });

    it.each([
      ["-", key],
      [".", key],
      ["+", key],
      ["-", fakeSecret("digitalocean-token")],
      [".", fakeSecret("digitalocean-token")],
      ["+", fakeSecret("digitalocean-token")],
    ])("masks the whole value when a token is joined by %s to the rest", (sep, token) => {
      const r = new Redactor();
      const rest = "abcdefgh1234";
      for (const value of [`${rest}${sep}${token}`, `${token}${sep}${rest}`]) {
        expect(r.redact(`password=${value} end`)).toBe("password=[REDACTED:labelled-secret] end");
        expect(r.redact(`https://u:${value}@db.example.com/x`)).toBe(
          "https://u:[REDACTED:url-password]@db.example.com/x",
        );
      }
    });

    it("leaves a value that is only placeholders and separators as it is", () => {
      const r = new Redactor();
      const other = fakeSecret("digitalocean-token");
      for (const text of [`password=${key}`, `password=${key}-${other}`, `token=${key}.`]) {
        const once = r.redact(text);
        expect(once).not.toContain("labelled-secret");
        expect(r.redact(once)).toBe(once);
      }
      expect(r.redact(`https://u:${key}@db.example.com/`)).toBe(
        `https://u:${masked}@db.example.com/`,
      );
    });

    it("leaves a JWT holding a key-shaped part to the JWT rule, which masks it whole", () => {
      const jwt = fakeSecret("supabase-anon-jwt");
      const signed = `${jwt.slice(0, jwt.lastIndexOf("."))}.sig-${key}`;
      expect(new Redactor().redact(`t=${signed};`)).toBe("t=[REDACTED:jwt];");
    });
  });

  describe("Azure DevOps PATs (84 characters, AZDO after the first 76)", () => {
    const pat = fakeSecret("azure-devops-token");
    const masked = "[REDACTED:azure-devops-token]";
    const matches = (text: string) => text.match(new RegExp(TOKEN_PATTERNS["azure-devops-token"]));

    it("places AZDO as Microsoft's example does: 76 characters, AZDO, 4 characters", () => {
      // Microsoft Purview's example value, assembled so no token-shaped literal is on disk.
      const lower = "abcdefghijklmnopqrstuvwxyz";
      const upper = lower.toUpperCase();
      const example = `${lower}012345679${upper}${lower.slice(0, 15)}AZDOabcd`;
      expect(example).toHaveLength(84);
      expect(example.indexOf("AZDO")).toBe(76);
      expect(matches(example)?.[0]).toBe(example);
      expect(pat).toHaveLength(84);
      expect(pat.indexOf("AZDO")).toBe(76);
    });

    it("matches only 84 characters with AZDO at its place", () => {
      const head = pat.slice(0, 76);
      const tail = pat.slice(80);
      for (const text of [
        `${head.slice(1)}AZDO${tail}`, // 83 characters
        `${head}AZDO${tail.slice(1)}`, // 83 characters
        `${head}xAZDO${tail}`, // 85 characters
        `${head}AZDO${tail}x`, // 85 characters
        `x${head}AZDO${tail}`, // 85 characters
        `${head}AZDP${tail}`, // no signature
        `${head}azdo${tail}`, // the signature in lower case
        `${head.slice(1)}AZDO${tail}x`, // 84 characters, AZDO one place early
        `${head}xAZDO${tail.slice(1)}`, // 84 characters, AZDO one place late
        `${head}AZ-O${tail}`, // a character outside the alphabet
      ]) {
        expect(matches(text), text).toBeNull();
      }
      expect(matches(`token ${pat}\n`)?.[0]).toBe(pat);
    });

    it("masks a PAT in text, beside separators", () => {
      const r = new Redactor();
      expect(r.redact(`AZURE_DEVOPS_TOKEN=${pat}\n`)).toBe(`AZURE_DEVOPS_TOKEN=${masked}\n`);
      expect(r.redact(`curl --user ":${pat}" https://dev.azure.com/org`)).toBe(
        `curl --user ":${masked}" https://dev.azure.com/org`,
      );
      expect(r.redact(`x-${pat}-x`)).toBe(`x-${masked}-x`);
      expect(r.redact(`_${pat}_`)).toBe(`_${masked}_`);
    });

    it("masks the whole value when a PAT is joined to the rest", () => {
      const r = new Redactor();
      const rest = "abcdefgh1234";
      for (const sep of ["-", ".", "+"]) {
        for (const value of [`${rest}${sep}${pat}`, `${pat}${sep}${rest}`]) {
          expect(r.redact(`password=${value} end`)).toBe("password=[REDACTED:labelled-secret] end");
          expect(r.redact(`https://u:${value}@dev.azure.com/org`)).toBe(
            "https://u:[REDACTED:url-password]@dev.azure.com/org",
          );
        }
      }
    });

    it("never re-masks its own placeholder", () => {
      const r = new Redactor();
      const once = r.redact(`token=${pat}`);
      expect(once).toBe(`token=${masked}`);
      expect(r.redact(once)).toBe(once);
    });
  });

  describe("Bitbucket API & access tokens (ATBB...)", () => {
    const token = fakeSecret("bitbucket-token");
    const masked = "[REDACTED:bitbucket-token]";

    it("masks Bitbucket tokens in env vars and Bearer headers without re-masking", () => {
      const r = new Redactor();
      expect(r.redact(`BITBUCKET_TOKEN=${token}\n`)).toBe(`BITBUCKET_TOKEN=${masked}\n`);
      expect(r.redact(`Authorization: Bearer ${token}`)).toBe(`Authorization: Bearer ${masked}`);
      const once = r.redact(`token=${token}`);
      expect(once).toBe(`token=${masked}`);
      expect(r.redact(once)).toBe(once);
    });
  });

  it("masks only the secret part of AWS secret assignments and URL passwords", () => {
    const r = new Redactor();
    expect(r.redact(`aws_secret_access_key=${"FAKE".repeat(10)}`)).toBe(
      "aws_secret_access_key=[REDACTED:aws-secret-access-key]",
    );
    expect(r.redact(`https://bob:${F}pw-9x!@example.com/x`)).toBe(
      "https://bob:[REDACTED:url-password]@example.com/x",
    );
    const interpolated = `db: postgres://user:${"$"}{DB_PASSWORD}@db:5432/app`;
    expect(r.redact(interpolated)).toBe(interpolated);
  });

  it("masks npm's _auth, and leaves _authToken to its own rule and other text alone", () => {
    const r = new Redactor();
    const token = fakeSecret("generic-password", "npm");
    const masked = "[REDACTED:npm-auth]";
    for (const login of [`ci:${token}`, "me:pw", "admin:admin"]) {
      const secret = Buffer.from(login).toString("base64");
      for (const [text, expected] of [
        [`_auth=${secret}\na=b`, `_auth=${masked}\na=b`],
        [`_auth = "${secret}"\r\n`, `_auth = "${masked}"\r\n`],
        [`//npm.example.com/:_auth=${secret}`, `//npm.example.com/:_auth=${masked}`],
        [`npm_config__auth=${secret} npm ci`, `npm_config__auth=${masked} npm ci`],
        [`{"_auth":"${secret}","b":1}`, `{"_auth":"${masked}","b":1}`],
        [`"{\\"_auth\\":\\"${secret}\\"}"`, `"{\\"_auth\\":\\"${masked}\\"}"`],
      ] as const) {
        expect(r.redact(text), text).toBe(expected);
        expect(r.redact(r.redact(text)), text).toBe(expected);
      }
    }
    expect(r.redact(`//npm.example.com/:_authToken=${token}`)).toBe(
      "//npm.example.com/:_authToken=[REDACTED:labelled-secret]",
    );
    for (const text of [
      "auth=required",
      "https://example.com/?auth=oauth2-proxy1",
      "basic_auth=Enabled12345",
      "_auth=",
      `_auth=\${NPM_AUTH}`,
      "_auth=$NPM_AUTH",
      "_auth=<base64-login>",
      "_auth = null",
      "this._auth = createAuth(options);",
      "this._auth = undefined;",
      "_auth_type=Basic12345",
    ]) {
      expect(r.redact(text), text).toBe(text);
    }
  });

  it("masks the login in Yarn's npmAuthIdent, in each way it is written", () => {
    const r = new Redactor();
    const secret = `ci:${fakeSecret("generic-password", "npm")}`;
    const masked = "[REDACTED:npm-auth-ident]";
    for (const [text, expected] of [
      [`npmAuthIdent: "${secret}"\na: b`, `npmAuthIdent: "${masked}"\na: b`],
      [`npmAuthIdent: ${secret}\na: b`, `npmAuthIdent: ${masked}\na: b`],
      [`npmAuthIdent: ci:a,#}'${secret}\r\na: b`, `npmAuthIdent: ${masked}\r\na: b`],
      [`npmAuthIdent: >-\n  ${secret}\na: b`, `npmAuthIdent: >-\n  ${masked}\na: b`],
      [`a: { npmAuthIdent: '${secret}', b: c }`, `a: { npmAuthIdent: '${masked}', b: c }`],
      [`{"npmAuthIdent":"a\\"${secret}","b":1}`, `{"npmAuthIdent":"${masked}","b":1}`],
      [`"{\\"npmAuthIdent\\":\\"${secret}\\"}"`, `"{\\"npmAuthIdent\\":\\"${masked}\\"}"`],
    ] as const) {
      expect(r.redact(text), text).toBe(expected);
      expect(r.redact(r.redact(text)), text).toBe(expected);
    }
    for (const text of [
      `npmAuthIdent: "${"$"}{NPM_IDENT}"`,
      `npmAuthIdent: "${"$"}{NPM_IDENT:-}"`,
      "npmAuthIdent:\nnodeLinker: node-modules",
      "Set npmAuthIdent in .yarnrc.yml.",
    ]) {
      expect(r.redact(text), text).toBe(text);
    }
  });

  it("masks DigitalOcean personal, OAuth and refresh tokens by value anywhere", () => {
    const r = new Redactor();
    const token = fakeSecret("digitalocean-token");
    for (const prefix of ["dop_", "doo_", "dor_"]) {
      const value = token.replace("dop_", prefix);
      expect(r.redact(`Authorization: Bearer ${value}\n`)).toBe(
        "Authorization: Bearer [REDACTED:digitalocean-token]\n",
      );
      expect(r.redact(`{"t":"${value}"}`)).toBe('{"t":"[REDACTED:digitalocean-token]"}');
    }
    expect(r.redact(`DIGITALOCEAN_TOKEN=${token}`)).toBe(
      "DIGITALOCEAN_TOKEN=[REDACTED:digitalocean-token]",
    );
    // Not a DigitalOcean token: wrong prefix or too short.
    const notToken = `dox_v1_${"ab".repeat(32)} dop_v1_abc`;
    expect(r.redact(notToken)).toBe(notToken);
  });

  it("masks labelled assignments only when the value looks random", () => {
    const r = new Redactor();
    expect(r.redact(`HCLOUD_TOKEN=${fakeSecret("hcloud-token")}`)).toBe(
      "HCLOUD_TOKEN=[REDACTED:labelled-secret]",
    );
    expect(r.redact(`"password": "${[F, "p4ss!", "w0rd#Zq"].join("")}"`)).toBe(
      '"password": "[REDACTED:labelled-secret]"',
    );
    // too short
    expect(r.redact("password=FAKEshort1")).toBe("password=FAKEshort1");
    // low entropy
    expect(r.redact("token=aaaaaaaaaaaaaaaaaaaa")).toBe("token=aaaaaaaaaaaaaaaaaaaa");
    // contains a code character
    expect(r.redact("token=config.github.tokenValue")).toBe("token=config.github.tokenValue");
  });

  describe("labelled keys that name where a secret is (T918)", () => {
    // A temp OpsCrew home has no dots, so the password file's path is long, random-looking and
    // free of code characters: exactly what the labelled-secret rule masks under a secret key.
    const posixPath = "/tmp/opscrew-e2e-Xq9Lm2/projects/3f9c2a7b1e04/portainer_password";
    // As `--json` prints it on Windows: backslashes escaped.
    const windowsPath = String.raw`C:\\Users\\someone\\AppData\\Local\\Temp\\opscrew-e2e-Xq9Lm2\\projects\\3f9c2a7b1e04\\portainer_password`;

    it("would mask these paths under a plain secret key (control)", () => {
      const r = new Redactor();
      expect(r.redact(`password=${posixPath}`)).toBe("password=[REDACTED:labelled-secret]");
      expect(r.redact(`"password": "${windowsPath}"`)).toBe(
        '"password": "[REDACTED:labelled-secret]"',
      );
    });

    it.each([
      `"passwordFile": "${windowsPath}"`,
      `"passwordFile": "${posixPath}"`,
      `password_file=${posixPath}`,
      `token_path: ${posixPath}`,
      `SECRET_KEY_FILE=${posixPath}`,
      `"passwordFileExists": "${posixPath}"`,
      `api_key_dir=${posixPath}`,
      `HCLOUD_TOKEN_DIR=${posixPath}`,
      `cloudflare_api_token_Path => "${posixPath}"`,
      `secretsDir := ${posixPath}`,
      `PASSWORD-FILE: '${posixPath}'`,
      `{"passwordFile": "${windowsPath}", "status": "running"}`,
    ])("leaves %s alone", (text) => {
      expect(new Redactor().redact(text)).toBe(text);
    });

    it("still masks registered literals inside such paths", () => {
      const r = new Redactor();
      const literal = fakeSecret("generic-password");
      r.addLiteral(literal, "portainer-password");
      expect(r.redact(`"passwordFile": "/tmp/${literal}/portainer_password"`)).toBe(
        '"passwordFile": "/tmp/[REDACTED:portainer-password]/portainer_password"',
      );
    });

    it("still masks every other labelled key, also base64 values with / + =", () => {
      const r = new Redactor();
      const random = fakeSecret("hcloud-token");
      const base64 = `${random.slice(0, 12)}/${random.slice(12, 20)}+${random.slice(20, 28)}==`;
      const cases: Array<[string, string]> = [
        [`password=${random}`, "password=[REDACTED:labelled-secret]"],
        [`token: "${base64}"`, 'token: "[REDACTED:labelled-secret]"'],
        [`"token": "${base64}"`, '"token": "[REDACTED:labelled-secret]"'],
        [`api_key=${base64}`, "api_key=[REDACTED:labelled-secret]"],
        [`secret: ${random}`, "secret: [REDACTED:labelled-secret]"],
        [`hcloud_token = "${random}"`, 'hcloud_token = "[REDACTED:labelled-secret]"'],
        [`cloudflare_api_token=${random}`, "cloudflare_api_token=[REDACTED:labelled-secret]"],
        [`SECRET_KEY=${random}`, "SECRET_KEY=[REDACTED:labelled-secret]"],
        // The key names a file only when it ends in the word, not when it merely contains it.
        [`token_file_secret=${random}`, "token_file_secret=[REDACTED:labelled-secret]"],
        [`passwordFileContents: ${random}`, "passwordFileContents: [REDACTED:labelled-secret]"],
        [`path_token=${random}`, "path_token=[REDACTED:labelled-secret]"],
      ];
      for (const [input, expected] of cases) expect(r.redact(input)).toBe(expected);
    });

    it("judges long keys by their ending and stays bounded", () => {
      const r = new Redactor();
      const random = fakeSecret("hcloud-token");
      const middle = "a".repeat(55);
      expect(r.redact(`password${middle}_file=${posixPath}`)).toBe(
        `password${middle}_file=${posixPath}`,
      );
      expect(r.redact(`password${middle}=${random}`)).toBe(
        `password${middle}=[REDACTED:labelled-secret]`,
      );
      const inputs = [
        `password${"a".repeat(1_000_000)}File=${posixPath}`,
        "passwordFile".repeat(100_000),
        "token_path-".repeat(100_000),
        `${"passwordFileExists".repeat(50_000)}: ${random}`,
      ];
      const started = Date.now();
      for (const input of inputs) expect(r.redact(input)).toBe(input);
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });

  it("never re-redacts its own placeholders", () => {
    const r = new Redactor();
    const once = r.redact(`token: ${GITHUB}`);
    expect(once).toBe("token: [REDACTED:github-token]");
    expect(r.redact(once)).toBe(once);
  });

  it("ignores literals shorter than 8 characters", () => {
    const r = new Redactor();
    r.addLiteral("short");
    r.addLiteral("");
    expect(r.redact("a short text")).toBe("a short text");
  });

  it("masks literals and their URL-encoded form, with a default label", () => {
    const r = new Redactor();
    r.addLiteral("FAKE p@ss/word&1");
    expect(r.redact("raw=FAKE p@ss/word&1")).toBe("raw=[REDACTED:secret]");
    expect(r.redact("q=FAKE%20p%40ss%2Fword%261")).toBe("q=[REDACTED:secret]");
  });

  it("prefers the longest literal when literals overlap", () => {
    const r = new Redactor();
    r.addLiteral("FAKEabcd", "SHORT");
    r.addLiteral("FAKEabcdefgh", "LONG");
    expect(r.redact("x FAKEabcdefgh y")).toBe("x [REDACTED:LONG] y");
  });

  it("supports custom rules with a capture group", () => {
    const r = new Redactor({
      rules: [
        { id: "custom", pattern: /session=([a-z]+)/g, group: 1, validate: (s) => s !== "ok" },
      ],
    });
    expect(r.redact("session=abcdef; session=ok")).toBe("session=[REDACTED:custom]; session=ok");
  });

  it("redactDeep returns a redacted copy without mutating the input", () => {
    const r = new Redactor();
    const input = {
      message: `token ${GITHUB}`,
      count: 3,
      nested: { list: ["plain", ANTHROPIC], flag: true, none: null },
    };
    const snapshot = structuredClone(input);
    const out = r.redactDeep(input);
    expect(out).toEqual({
      message: "token [REDACTED:github-token]",
      count: 3,
      nested: { list: ["plain", "[REDACTED:anthropic-api-key]"], flag: true, none: null },
    });
    expect(input).toEqual(snapshot);
    expect(out).not.toBe(input);
    expect(r.redactDeep(`x ${GITHUB}`)).toBe("x [REDACTED:github-token]");
  });

  it("redactDeep returns the value itself where nothing was masked and keeps other objects", () => {
    const untouched = { list: ["plain", 1], nested: { flag: true } };
    expect(redactDeep(untouched, (text) => text)).toBe(untouched);
    const when = new Date(0);
    const input = { secret: `x ${GITHUB}`, clean: { a: "b" }, when };
    const out = redactDeep(input, new Redactor().redact);
    expect(out.secret).toBe("x [REDACTED:github-token]");
    expect(out.clean).toBe(input.clean);
    expect(out.when).toBe(when);
    const crafted = JSON.parse(`{"__proto__": "${GITHUB}"}`) as Record<string, unknown>;
    const masked = redactDeep(crafted, new Redactor().redact);
    expect(Object.getPrototypeOf(masked)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(masked, "__proto__")?.value).toBe(
      "[REDACTED:github-token]",
    );
  });

  it("handles large adversarial input in linear time", () => {
    const inputs = [
      "a.b-".repeat(250_000),
      "token_token-".repeat(100_000),
      `${"x".repeat(1_000_000)}://`,
      `eyJ${"a".repeat(1_000_000)}`,
    ];
    const r = new Redactor();
    const started = Date.now();
    for (const input of inputs) expect(r.redact(input)).toBe(input);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("redact can be passed around as a plain function", () => {
    const { redact } = new Redactor();
    expect(redact(GITHUB)).toBe("[REDACTED:github-token]");
  });
});

describe("names with word boundaries (T1011)", () => {
  it("masks a short host name only as a whole name, ignoring case", () => {
    const r = new Redactor();
    r.addName("nas", "portainer-address");
    expect(
      r.redact(
        [
          "Connected to nas, NAS:9443 and https://Nas/api; ssh admin@nas.",
          "Kept: nas.url, nas-agent, opscrew-nas-tunnel, my_nas, nas.lan, shop.nas, nasa, 10.nas.",
        ].join("\n"),
      ),
    ).toBe(
      [
        "Connected to [REDACTED:portainer-address], [REDACTED:portainer-address]:9443 and https://[REDACTED:portainer-address]/api; ssh admin@[REDACTED:portainer-address].",
        "Kept: nas.url, nas-agent, opscrew-nas-tunnel, my_nas, nas.lan, shop.nas, nasa, 10.nas.",
      ].join("\n"),
    );
  });

  it("never garbles stack names, question ids or placeholders that contain the name", () => {
    const r = new Redactor();
    r.addName("portainer:9443", "portainer-address");
    r.addName("https://portainer:9443", "portainer-address");
    r.addLiteral(fakeSecret("generic-password", "portainer-token"), "PORTAINER_API_KEY");
    const text =
      "Removed opscrew-shop-portainer-tunnel; answer portainer.url; [REDACTED:portainer-address]; PORTAINER:9443 and https://portainer:9443/api.";
    expect(r.redact(text)).toBe(
      "Removed opscrew-shop-portainer-tunnel; answer portainer.url; [REDACTED:portainer-address]; [REDACTED:portainer-address] and [REDACTED:portainer-address]/api.",
    );
    expect(r.redact(r.redact(text))).toBe(r.redact(text));
  });

  it("still masks secrets wherever they appear, also when they contain a name", () => {
    const r = new Redactor();
    const secret = `portainer${fakeSecret("generic-password", "inner")}nas`;
    r.addName("portainer");
    r.addName("nas");
    r.addLiteral(secret, "PORTAINER_API_KEY");
    expect(r.redact(`key=${secret}; in-a-word-${secret}-x`)).toBe(
      "key=[REDACTED:PORTAINER_API_KEY]; in-a-word-[REDACTED:PORTAINER_API_KEY]-x",
    );
    expect(r.redact(`token ${GITHUB} on nas`)).toBe(
      "token [REDACTED:github-token] on [REDACTED:name]",
    );
  });

  it("prefers the longest name, masks the URL-encoded form and ignores blank names", () => {
    const r = new Redactor();
    r.addName("nas", "SHORT");
    r.addName("nas:9443", "LONG");
    r.addName("https://nas:9443", "URL");
    r.addName("   ");
    r.addName("");
    expect(r.redact("at nas:9443 and https://nas:9443 and nas")).toBe(
      "at [REDACTED:LONG] and [REDACTED:URL] and [REDACTED:SHORT]",
    );
    expect(r.redact("u=https%3A%2F%2Fnas%3A9443")).toBe("u=[REDACTED:URL]");
    expect(r.redact("nothing here")).toBe("nothing here");
  });

  it("escapes names, so a dotted address matches only itself", () => {
    const r = new Redactor();
    r.addName("10.0.0.5");
    expect(r.redact("at 10.0.0.5:9443, not 10.0.0.50, 110.0.0.5 or 10a0b0c5")).toBe(
      "at [REDACTED:name]:9443, not 10.0.0.50, 110.0.0.5 or 10a0b0c5",
    );
  });

  it("masks a name after a colon, but never at the start of a placeholder", () => {
    const r = new Redactor();
    r.addName("nas", "host");
    r.addName("10.0.0.5", "ip");
    r.addLiteral(fakeSecret("generic-password", "colon"), "nas");
    expect(
      r.redact(
        `DNS:nas, host:NAS, ip:10.0.0.5, key ${fakeSecret("generic-password", "colon")}, [REDACTED:nas] and [redacted:Nas]`,
      ),
    ).toBe(
      "DNS:[REDACTED:host], host:[REDACTED:host], ip:[REDACTED:ip], key [REDACTED:nas], [REDACTED:nas] and [redacted:Nas]",
    );
  });

  it("masks a name right after a percent-escape", () => {
    const r = new Redactor();
    r.addName("nas", "host");
    expect(r.redact("u=http%3A%2F%2Fnas%3A9443; p=%2F%2FNAS; e=user%40nas; kept %2Fnas.lan")).toBe(
      "u=http%3A%2F%2F[REDACTED:host]%3A9443; p=%2F%2F[REDACTED:host]; e=user%40[REDACTED:host]; kept %2Fnas.lan",
    );
    const url = new Redactor();
    url.addName("https://nas:9443", "URL");
    expect(url.redact("x=HTTPS%3a%2f%2fNAS%3a9443&y")).toBe("x=[REDACTED:URL]&y");
  });

  it("redactSecrets masks literals and token patterns but never registered names", () => {
    const secret = fakeSecret("generic-password");
    const r = new Redactor();
    r.addName("nas");
    r.addLiteral(secret);
    const command = `node nas/server.js ${secret}`;
    expect(r.redactSecrets(command)).toBe("node nas/server.js [REDACTED:secret]");
    expect(r.redactSecrets(`curl -H ${GITHUB}`)).toBe("curl -H [REDACTED:github-token]");
    expect(r.redact(command)).toBe("node [REDACTED:name]/server.js [REDACTED:secret]");
  });

  it("redactDeep masks names in nested values", () => {
    const r = new Redactor();
    r.addName("nas");
    expect(r.redactDeep({ list: ["on NAS", "nas-agent"] })).toEqual({
      list: ["on [REDACTED:name]", "nas-agent"],
    });
  });

  it("stays linear on long runs of name characters", () => {
    const r = new Redactor();
    r.addName("nas");
    r.addName("portainer:9443");
    const input = `${"nas-".repeat(200_000)}${"portainer:".repeat(100_000)}`;
    const started = Date.now();
    expect(r.redact(input)).toBe(input);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("replaceNames", () => {
  it("replaces whole names with a readable text, longest first, ignoring case", () => {
    expect(
      replaceNames(
        "Connected to https://NAS:9443/api, nas:9443 and nas; kept nas.url and opscrew-nas-x.",
        ["nas", "nas:9443", "https://nas:9443"],
        "your Portainer",
      ),
    ).toBe(
      "Connected to your Portainer/api, your Portainer and your Portainer; kept nas.url and opscrew-nas-x.",
    );
    expect(replaceNames("unchanged", [], "x")).toBe("unchanged");
    expect(replaceNames("unchanged", ["", " "], "x")).toBe("unchanged");
  });

  it("replaces the URL-encoded forms, names after a colon or an escape, never placeholders", () => {
    expect(
      replaceNames(
        "u=https%3A%2F%2Fnas%3A9443&h=host:nas&e=user%40NAS; [REDACTED:nas] stays",
        ["https://nas:9443", "nas"],
        "your Portainer",
      ),
    ).toBe("u=your Portainer&h=host:your Portainer&e=user%40your Portainer; [REDACTED:nas] stays");
  });
});

describe("DEFAULT_REDACTION_RULES", () => {
  it("has unique ids and global patterns", () => {
    const ids = DEFAULT_REDACTION_RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const rule of DEFAULT_REDACTION_RULES) expect(rule.pattern.global).toBe(true);
  });

  it("masks every token family in TOKEN_PATTERNS with the rule of the same id", () => {
    for (const [id, pattern] of Object.entries(TOKEN_PATTERNS)) {
      expect(pattern.global).toBe(true);
      expect(DEFAULT_REDACTION_RULES.find((rule) => rule.id === id)?.pattern).toBe(pattern);
    }
    expect(Object.keys(TOKEN_PATTERNS)).toContain("github-token");
  });

  const declared = CLOUD_PROVIDER_DECLARATIONS.flatMap((d) => d.credentials.redaction);

  it("puts the cloud providers' declared rules, in order, just before url-password", () => {
    const ids = DEFAULT_REDACTION_RULES.map((rule) => rule.id);
    const at = ids.indexOf("url-password");
    expect(declared.length).toBeGreaterThan(0);
    expect(ids.slice(at - declared.length, at)).toEqual(declared.map((entry) => entry.id));
    expect(ids.slice(at)).toEqual([
      "url-password",
      "npm-auth-ident",
      "npm-auth",
      "labelled-secret",
    ]);
    for (const entry of declared) {
      const rule = DEFAULT_REDACTION_RULES.find((r) => r.id === entry.id);
      expect(
        rule?.pattern.source.endsWith(entry.pattern.source.replace(/^\(\?<!\[[^\]]+\]\)/, "")),
      ).toBe(true);
      expect(rule?.pattern.flags).toBe(entry.pattern.flags);
      expect(rule?.group).toBe(entry.group);
      expect(Object.hasOwn(TOKEN_PATTERNS, entry.id), entry.id).toBe(false);
    }
  });

  it.each(declared)("masks the filled sample of $id with its own rule", ({ id, sample }) => {
    expect(new Redactor().redact(`value ${fakeToken(sample)} end`)).toBe(
      `value [REDACTED:${id}] end`,
    );
  });

  it("masks a JWT around a declared token whole, never less than the token", () => {
    // Moving the declared rules after `jwt` can only mask more: a JWT holding a token-shaped run
    // is masked whole, where the run alone was masked before. A token with characters a JWT never
    // holds (`@`, `!`, `=`) leaves no JWT, and its own rule then masks the whole run instead.
    for (const { id, sample } of declared) {
      const jwt = fakeSecret("supabase-anon-jwt");
      const inside = `${jwt.slice(0, jwt.lastIndexOf("."))}.${fakeToken(sample)}`;
      expect(["t=[REDACTED:jwt];", `t=[REDACTED:${id}];`], id).toContain(
        new Redactor().redact(`t=${inside};`),
      );
    }
  });
});

describe("maskSecret", () => {
  it("shows the first 4 characters of values with at least 12 characters", () => {
    expect(maskSecret("FAKEabcdefgh")).toBe("FAKE…(12 chars)");
    expect(maskSecret(GITHUB)).toBe("ghp_…(40 chars)");
  });

  it("shows only the length for short values", () => {
    expect(maskSecret("FAKEabc")).toBe("…(7 chars)");
    expect(maskSecret("")).toBe("…(0 chars)");
  });
});

describe("shannonEntropy", () => {
  it("computes bits per character", () => {
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("aaaa")).toBe(0);
    expect(shannonEntropy("abcd")).toBeCloseTo(2);
  });
});

describe("registerEnvSecrets", () => {
  it("registers known secret names and suffix matches, skipping short and undefined values", () => {
    const r = new Redactor();
    const count = registerEnvSecrets(r, {
      HCLOUD_TOKEN: "FAKEhcloud01",
      TF_ENCRYPTION: "FAKE-encryption-config",
      MY_SERVICE_SECRET: "FAKEsvcsecret",
      Db_Password: "FAKEdbpassword",
      DEPLOY_PRIVATE_KEY: "FAKEprivatekey",
      SENDGRID_API_KEY: "FAKEsendgrid",
      LEGACY_PASSWD: "FAKEpasswd",
      SHORT_TOKEN: "FAKE123",
      UNSET_TOKEN: undefined,
      HOME: "/home/someone-long",
      PATH: "/usr/bin:/bin",
    });
    expect(count).toBe(7);
    expect(r.redact("FAKEhcloud01")).toBe("[REDACTED:HCLOUD_TOKEN]");
    expect(r.redact("FAKEsvcsecret")).toBe("[REDACTED:MY_SERVICE_SECRET]");
    expect(r.redact("FAKEdbpassword")).toBe("[REDACTED:Db_Password]");
    expect(r.redact("FAKE123 /home/someone-long")).toBe("FAKE123 /home/someone-long");
  });

  it.each([
    "DJANGO_SECRET_KEY",
    "MINIO_ACCESS_KEY",
    "NGROK_AUTHTOKEN",
    "CLIENT_SECRET_VALUE",
    "CLOUDFLARE_API_KEY",
    "OPSCREW_STATE_PASSPHRASE",
  ])("masks the value of %s, a name the agent environment also strips", (name) => {
    const value = fakeSecret("generic-password", name);
    const r = new Redactor();
    expect(registerEnvSecrets(r, { [name]: value })).toBe(1);
    expect(r.redact(`value ${value}`)).toBe(`value [REDACTED:${name}]`);
  });

  it("registers the provider, model and OpsCrew secrets by name", () => {
    const names = [
      "HCLOUD_TOKEN",
      "CLOUDFLARE_API_TOKEN",
      "CF_API_TOKEN",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "OPENAI_API_KEY",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "DIGITALOCEAN_TOKEN",
      "NAMECHEAP_API_KEY",
      "PORKBUN_API_KEY",
      "PORKBUN_SECRET_API_KEY",
      "GODADDY_API_TOKEN",
      "OPSCREW_DNSSRV_TOKEN",
      "OPSCREW_DNSSRV_ACME_TOKEN",
      "OPSCREW_STATE_PASSPHRASE",
      "TF_ENCRYPTION",
    ];
    const env = Object.fromEntries(names.map((name) => [name, `FAKE-value-of-${name}`]));
    expect(registerEnvSecrets(new Redactor(), env)).toBe(names.length);
  });

  it("masks age keys, the legacy and the post-quantum hybrid form", () => {
    const r = new Redactor();
    for (const kind of ["age", "age-pq"] as const) {
      const key = fakeSecret(kind);
      const out = r.redact(`SOPS_AGE_KEY=${key}`);
      expect(out).toBe("SOPS_AGE_KEY=[REDACTED:age-secret-key]");
    }
  });

  it("masks a token right after a terminal's colour code, raw or written", () => {
    const r = new Redactor();
    const token = fakeSecret("github-token");
    for (const code of ["\u001b[32m", "\u001b[1;31m", "\\u001b[32m", "\\u001B[0m"]) {
      expect(r.redact(`log ${code}${token}`), code).toBe(`log ${code}[REDACTED:github-token]`);
    }
    // Without the code's own start, the `m` is part of a longer word.
    expect(r.redact(`log [32m${token}`)).toBe(`log [32m${token}`);
  });

  it("masks an age key right after a letter, a digit or a written line end", () => {
    const r = new Redactor();
    for (const kind of ["age", "age-pq"] as const) {
      const key = fakeSecret(kind);
      for (const before of ["\\n", "x", "9", "_"]) {
        expect(r.redact(`# key${before}${key}`)).toBe(`# key${before}[REDACTED:age-secret-key]`);
      }
    }
    const prose =
      "Paste your key (AGE-SECRET-KEY-PQ-1… or AGE-SECRET-KEY-1…), MY_AGE-SECRET-KEY-1 too.";
    expect(r.redact(prose)).toBe(prose);
    const long = "AGE-SECRET-KEY-1A".repeat(20_000);
    const started = performance.now();
    expect(r.redact(long)).toBe(long);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  const KINDS: Record<string, string> = {
    "github-token": fakeSecret("github-token"),
    "github-pat": fakeSecret("github-pat"),
    "gitlab-token": fakeSecret("gitlab-token"),
    "azure-devops-token": fakeSecret("azure-devops-token"),
    "bitbucket-token": fakeSecret("bitbucket-token"),
    "anthropic-api-key": fakeSecret("anthropic-key"),
    "openai-api-key": fakeSecret("openai-key"),
    "aws-access-key-id": fakeSecret("aws-access-key-id"),
    "stripe-secret-key": fakeSecret("stripe-live-key"),
    "slack-token": fakeSecret("slack-bot-token"),
    "tailscale-key": fakeSecret("tailscale-key"),
    jwt: fakeSecret("supabase-anon-jwt"),
    "google-api-key": fakeSecret("google-api-key"),
    "dnssrv-token": fakeSecret("dnssrv-cli-token"),
    "mongodb-atlas-sa-secret": fake(["mdb_sa", "_sk_"].join(""), "FAKE".repeat(8)),
    ...Object.fromEntries(
      CLOUD_PROVIDER_DECLARATIONS.flatMap((d) =>
        d.credentials.redaction.map(({ id, sample }) => [id, fakeToken(sample)]),
      ),
    ),
  };
  /** A user and realm come first in these, so a letter before one is part of it. */
  const NAMED = new Set(["proxmox-api-token"]);

  it("knows a sample of every token kind with a start of its own", () => {
    const starts = DEFAULT_REDACTION_RULES.filter((rule) =>
      rule.pattern.source.includes("(?<=(?:"),
    );
    expect(starts.map((rule) => rule.id).sort()).toEqual(
      [...Object.keys(KINDS), "npm-auth"].sort(),
    );
  });

  it.each(Object.entries(KINDS))("masks a %s right after a written escape", (id, token) => {
    const r = new Redactor();
    const escapes = ["\\n", "\\r", "\\t", "\\\\n", "\\012", "\\x0a", "\\u000a", "\\u000A"];
    for (const before of [...escapes, "\\u2028", "%0A", "%0a", "%20", "%3D"]) {
      const masked = r.redact(`one${before}${token}${before}two`);
      expect(masked, before).not.toContain(token);
      if (NAMED.has(id)) continue;
      expect(masked, before).toBe(`one${before}[REDACTED:${id}]${before}two`);
    }
  });

  it("masks an npm login right after a written line end", () => {
    const login = Buffer.from("name:FAKE-password").toString("base64");
    expect(new Redactor().redact(`a=b\\n_auth=${login}`)).toBe("a=b\\n_auth=[REDACTED:npm-auth]");
  });

  it("leaves a token's shape inside a longer word, whatever stands for the letters", () => {
    for (const id of Object.keys(TOKEN_PATTERNS) as (keyof typeof TOKEN_PATTERNS)[]) {
      const token = KINDS[id];
      if (token === undefined) continue;
      // `%41`, `\x41` and `\u0041` are the letter A.
      for (const before of ["n", "0A", "u000a", "\\q9", "%41", "\\x41", "\\u0041"]) {
        expect(`${before}${token}`.match(TOKEN_PATTERNS[id]), `${id} ${before}`).toBeNull();
      }
    }
    const { "bitbucket-token": token } = KINDS;
    for (const before of ["%2F", "%2b", "\\u002f"]) {
      expect(`${before}${token}`.match(TOKEN_PATTERNS["bitbucket-token"]), before).toBeNull();
    }
  });

  it("reads long runs of escapes and token starts in linear time", () => {
    const r = new Redactor();
    for (const part of [
      "\\n",
      "%0A",
      "\\u000a",
      "%0Aghp_",
      "\\nsk-ant-",
      "\\neyJaaaaa.",
      "%",
      "\\",
    ]) {
      const long = part.repeat(200_000 / part.length);
      const started = performance.now();
      expect(r.redact(long)).toBe(long);
      expect(performance.now() - started, part).toBeLessThan(4_000);
    }
  });

  it("masks OpsCrew Managed DNS CLI and ACME DNS-01 bearer tokens (#187)", () => {
    const cli = fakeSecret("dnssrv-cli-token", "redact-test");
    const acme = fakeSecret("dnssrv-acme-token", "redact-test");
    const r = new Redactor();
    expect(r.redact(`Authorization: Bearer ${cli}`)).toBe(
      "Authorization: Bearer [REDACTED:dnssrv-token]",
    );
    expect(r.redact(`OPSCREW_DNSSRV_ACME_TOKEN=${acme}\n`)).toBe(
      "OPSCREW_DNSSRV_ACME_TOKEN=[REDACTED:dnssrv-token]\n",
    );
    // Uppercase hex UUIDs/suffixes are redacted too.
    expect(r.redact(`Bearer dnssrv_cli_${cli.slice("dnssrv_cli_".length).toUpperCase()}`)).toBe(
      "Bearer [REDACTED:dnssrv-token]",
    );
    // Non-matching short/malformed strings stay untouched.
    expect(r.redact("dnssrv_cli_not-a-uuid_1234")).toBe("dnssrv_cli_not-a-uuid_1234");
  });

  it("masks MongoDB Atlas OAuth 2.0 Service Account secrets (Feature 114 Wave 4)", () => {
    const saSecret = fake(["mdb_sa", "_sk_"].join(""), [F, "9xQ2mL7pR4", F, "8kN1"].join(""));
    const clientSecret = [F, "AtlasClient", "S3cret9xQ2"].join("");
    const r = new Redactor();
    expect(r.redact(`MONGODB_ATLAS_CLIENT_SECRET=${saSecret}`)).toBe(
      "MONGODB_ATLAS_CLIENT_SECRET=[REDACTED:mongodb-atlas-sa-secret]",
    );
    expect(r.redact(`Bearer ${saSecret} failed`)).toBe(
      "Bearer [REDACTED:mongodb-atlas-sa-secret] failed",
    );
    expect(r.redact(`MONGODB_ATLAS_CLIENT_SECRET=${clientSecret}`)).toBe(
      "MONGODB_ATLAS_CLIENT_SECRET=[REDACTED:mongodb-atlas-client-secret]",
    );
    // Placeholders and short non-secret strings stay untouched.
    expect(r.redact("MONGODB_ATLAS_CLIENT_SECRET=$SECRET")).toBe(
      "MONGODB_ATLAS_CLIENT_SECRET=$SECRET",
    );
    expect(r.redact("mdb_sa_sk_short")).toBe("mdb_sa_sk_short");
  });
});

describe("the rules' speed", () => {
  it("takes well under a second on a long line made of one rule's parts", () => {
    const many = (text: string) => text.repeat(Math.ceil(200_000 / text.length));
    for (const line of [
      `npmAuthIdent: "${many("\\")}x`,
      `npmAuthIdent: "${many('" ')}`,
      `token=${many("[REDACTED:")}`,
      many("token"),
      `token${many(" ")}`,
      `a://${many("a:")}`,
      many("-----BEGIN "),
      many("PuTTY-User-Key-File-1:"),
      many("eyJaaaaaaa.eyJaaaaaa."),
      `_auth${many("\\")}`,
    ]) {
      const start = performance.now();
      new Redactor().redact(line);
      expect(performance.now() - start).toBeLessThan(1_500);
    }
  });
});
