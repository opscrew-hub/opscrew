import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Finding } from "@opscrew/contracts";
import { findExecutable } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  contextFor,
  expectNoFakeValues,
  gitIn,
  gitRunner,
  isolatedGit,
  keys,
  type MaterializedFixture,
  materialize,
  scanWith,
} from "../scan/test-utils";
import { holdsNpmToken, npmTokens } from "./npm-settings";
import { createSecretsScanner, findSecrets, isUncheckedBinary } from "./secrets";

let fixture: MaterializedFixture | undefined;
afterEach(async () => {
  await fixture?.cleanup();
  fixture = undefined;
});

async function scanFixture(tracked?: readonly string[]): Promise<Finding[]> {
  fixture = await materialize("secrets/app");
  if (tracked) await mkdir(path.join(fixture.dir, ".git"));
  const context = await contextFor(fixture.dir, tracked ? gitRunner(tracked) : undefined);
  return scanWith(createSecretsScanner(), context);
}

function find(findings: Finding[], ruleId: string, file: string): Finding {
  const finding = findings.find((f) => f.ruleId === ruleId && f.file === file);
  if (!finding) throw new Error(`missing ${ruleId} in ${file}: ${keys(findings).join(", ")}`);
  return finding;
}

describe("createSecretsScanner", () => {
  it("is a built-in scanner with the opscrew-secrets id", () => {
    const scanner = createSecretsScanner();
    expect(scanner.id).toBe("opscrew-secrets");
    expect(scanner.kind).toBe("builtin");
  });

  it("finds every token family, generic secret and private key in the fixture", async () => {
    const findings = await scanFixture();
    expect(keys(findings)).toEqual(
      [
        "secrets/github-token@src/github.ts:2",
        "secrets/github-token@src/github.ts:3",
        "secrets/anthropic-api-key@src/ai.py:3",
        "secrets/openai-api-key@src/ai.py:4",
        "secrets/aws-access-key-id@src/ai.py:5",
        "secrets/aws-secret-access-key@src/ai.py:6",
        "secrets/stripe-secret-key@src/billing.js:1",
        "secrets/slack-token@src/billing.js:2",
        "secrets/google-api-key@src/billing.js:3",
        "secrets/url-credentials@config/db.ts:1",
        "secrets/hcloud-token@deploy/vars.sh:2",
        "secrets/cloudflare-api-token@deploy/vars.sh:3",
        "secrets/generic-high-entropy@config/settings.yaml:3",
        "secrets/private-key@certs/server.key:1",
        "secrets/private-key@certs/client.p12:",
        "secrets/generic-high-entropy@.env:3",
        "secrets/env-not-ignored@.env:2",
      ].sort(),
    );
    for (const finding of findings) {
      expect(finding.source).toBe("opscrew-secrets");
      expect(finding.category).toBe("secret");
      expect(finding.id).toMatch(/^[0-9a-f]{16}$/);
      expect(finding.description.length).toBeGreaterThan(20);
      expect(finding.remediation.length).toBeGreaterThan(20);
    }
  });

  it("assigns severities per the plan", async () => {
    const findings = await scanFixture();
    expect(find(findings, "secrets/stripe-secret-key", "src/billing.js").severity).toBe("critical");
    expect(find(findings, "secrets/google-api-key", "src/billing.js").severity).toBe("medium");
    expect(find(findings, "secrets/aws-access-key-id", "src/ai.py").severity).toBe("high");
    expect(find(findings, "secrets/hcloud-token", "deploy/vars.sh").severity).toBe("critical");
    expect(find(findings, "secrets/private-key", "certs/server.key").severity).toBe("critical");
    expect(find(findings, "secrets/url-credentials", "config/db.ts").severity).toBe("high");
  });

  it("masks evidence with maskSecret", async () => {
    const findings = await scanFixture();
    const github = find(findings, "secrets/github-token", "src/github.ts");
    expect(github.evidence).toBe(`ghp_…(${fakeSecret("github-token").length} chars)`);
    const generic = find(findings, "secrets/generic-high-entropy", "config/settings.yaml");
    expect(generic.evidence).toMatch(/^password=Fake…\(\d+ chars\)$/);
    const env = find(findings, "secrets/env-not-ignored", ".env");
    expect(env.evidence).toBe("PORT, SESSION_SECRET");
  });

  it("never puts a generated fake value into any finding field", async () => {
    const findings = await scanFixture([".env", "src/github.ts"]);
    expectNoFakeValues(findings, fixture?.fakes ?? []);
  });

  it("reports a git-tracked .env as committed (critical)", async () => {
    const findings = await scanFixture([".env", "src/github.ts"]);
    const env = find(findings, "secrets/committed-env", ".env");
    expect(env.severity).toBe("critical");
    expect(env.title).toContain("Committed .env");
    expect(findings.some((f) => f.ruleId === "secrets/env-not-ignored")).toBe(false);
  });

  it("still inspects a committed .env that .gitignore now hides", async () => {
    fixture = await materialize("secrets/app");
    await writeFile(path.join(fixture.dir, ".gitignore"), ".env\n");
    await mkdir(path.join(fixture.dir, ".git"));
    const context = await contextFor(fixture.dir, gitRunner([".env"]));
    expect(context.files).not.toContain(".env");
    const findings = await scanWith(createSecretsScanner(), context);
    expect(find(findings, "secrets/committed-env", ".env").severity).toBe("critical");
  });

  it("ignores an untracked .env that .gitignore excludes", async () => {
    fixture = await materialize("secrets/app");
    await writeFile(path.join(fixture.dir, ".gitignore"), ".env\n");
    await mkdir(path.join(fixture.dir, ".git"));
    const findings = await scanWith(
      createSecretsScanner(),
      await contextFor(fixture.dir, gitRunner(["src/github.ts"])),
    );
    expect(findings.filter((f) => f.file === ".env")).toEqual([]);
  });

  it("skips placeholders, env references, docs prose, examples and anon JWTs", async () => {
    const findings = await scanFixture();
    const files = new Set(findings.map((f) => f.file));
    expect(files.has("src/negatives.ts")).toBe(false);
    expect(files.has("docs/SETUP.md")).toBe(false);
    expect(files.has(".env.example")).toBe(false);
    expect(findings.filter((f) => f.file === "config/db.ts")).toHaveLength(1);
  });

  it("skips minified lines but still finds PEM blocks inside them", async () => {
    fixture = await materialize("secrets/app");
    const filler = "x=1;".repeat(1_500);
    const pem = fakeSecret("private-key-pem", "minified").replace(/\n/g, "\\n");
    await mkdir(path.join(fixture.dir, "public"));
    await writeFile(
      path.join(fixture.dir, "public", "vendor.min.js"),
      `${filler}var t="${fakeSecret("github-token", "minified")}";var k="${pem}";\n`,
    );
    const findings = await scanWith(createSecretsScanner(), await contextFor(fixture.dir));
    expect(keys(findings.filter((f) => f.file === "public/vendor.min.js"))).toEqual([
      "secrets/private-key@public/vendor.min.js:1",
    ]);
  });

  it("skips binary files and lockfiles", async () => {
    fixture = await materialize("secrets/app");
    const token = fakeSecret("github-token", "binary");
    await writeFile(path.join(fixture.dir, "blob.dat"), `\0\0${token}`);
    await writeFile(path.join(fixture.dir, "logo.png"), token);
    await writeFile(path.join(fixture.dir, "package-lock.json"), `{"x":"${token}"}`);
    const findings = await scanWith(createSecretsScanner(), await contextFor(fixture.dir));
    const files = new Set(findings.map((f) => f.file));
    for (const file of ["blob.dat", "logo.png", "package-lock.json"]) {
      expect(files.has(file)).toBe(false);
    }
  });

  it("rates encrypted private keys high and Stripe test keys medium", async () => {
    fixture = await materialize("secrets/app");
    const body = fakeSecret("private-key-pem", "enc")
      .replace(/PRIVATE KEY/g, "ENCRYPTED PRIVATE KEY")
      .split("\n");
    await writeFile(path.join(fixture.dir, "enc.pem"), `${body.join("\n")}\n`);
    const testKey = fakeSecret("stripe-live-key", "test").replace("sk_live_", "sk_test_");
    await writeFile(path.join(fixture.dir, "pay.ts"), `const s = "${testKey}";\n`);
    const findings = await scanWith(createSecretsScanner(), await contextFor(fixture.dir));
    expect(find(findings, "secrets/private-key", "enc.pem").severity).toBe("high");
    expect(find(findings, "secrets/stripe-secret-key", "pay.ts").severity).toBe("medium");
  });

  it("flags DigitalOcean personal, OAuth and refresh tokens with masked evidence", async () => {
    fixture = await materialize("secrets/app");
    const token = fakeSecret("digitalocean-token", "do");
    const oauth = token.replace("dop_", "doo_");
    const refresh = token.replace("dop_", "dor_");
    await writeFile(
      path.join(fixture.dir, "do.sh"),
      `export DIGITALOCEAN_TOKEN=${token}\nauth="${oauth}"\nrefresh: ${refresh}\nnot: dox_v1_${"a".repeat(64)}\n`,
    );
    const findings = (await scanWith(createSecretsScanner(), await contextFor(fixture.dir))).filter(
      (f) => f.file === "do.sh",
    );
    expect(keys(findings.filter((f) => f.ruleId === "secrets/digitalocean-token"))).toEqual([
      "secrets/digitalocean-token@do.sh:1",
      "secrets/digitalocean-token@do.sh:2",
      "secrets/digitalocean-token@do.sh:3",
    ]);
    const first = find(findings, "secrets/digitalocean-token", "do.sh");
    expect(first.severity).toBe("critical");
    expect(first.evidence).toBe(`dop_…(${token.length} chars)`);
    expectNoFakeValues(findings, [token, oauth, refresh]);
  });

  it("flags both OpsCrew Managed DNS tokens in rendered files, plans and workflows, masked (#187)", async () => {
    fixture = await materialize("secrets/app");
    const cli = fakeSecret("dnssrv-cli-token", "scan");
    const acme = fakeSecret("dnssrv-acme-token", "scan");
    await mkdir(path.join(fixture.dir, "opscrew/runtime"), { recursive: true });
    await mkdir(path.join(fixture.dir, ".github/workflows"), { recursive: true });
    await writeFile(
      path.join(fixture.dir, "opscrew/runtime/compose.yaml"),
      `services:\n  app:\n    environment:\n      OPSCREW_DNSSRV_ACME_TOKEN: ${acme}\n`,
    );
    await writeFile(
      path.join(fixture.dir, "opscrew/plan.yaml"),
      `dns:\n  provider: dnssrv\n  token: "${cli}"\n`,
    );
    await writeFile(
      path.join(fixture.dir, ".github/workflows/opscrew-deploy.yml"),
      `env:\n  OPSCREW_DNSSRV_TOKEN: ${cli}\n  OPSCREW_DNSSRV_URL: https://app.opscrew.dev/m/dnssrv\n`,
    );
    const findings = (await scanWith(createSecretsScanner(), await contextFor(fixture.dir))).filter(
      (f) => f.ruleId === "secrets/dnssrv-token",
    );
    expect(keys(findings).sort()).toEqual(
      [
        "secrets/dnssrv-token@.github/workflows/opscrew-deploy.yml:2",
        "secrets/dnssrv-token@opscrew/plan.yaml:3",
        "secrets/dnssrv-token@opscrew/runtime/compose.yaml:4",
      ].sort(),
    );
    for (const finding of findings) expect(finding.severity).toBe("critical");
    expectNoFakeValues(findings, [cli, acme]);
  });

  it("flags an Azure DevOps PAT through the git platforms' rules, masked", async () => {
    fixture = await materialize("secrets/app");
    const token = fakeSecret("azure-devops-token", "scan");
    await writeFile(
      path.join(fixture.dir, "azure.sh"),
      `export AZURE_DEVOPS_TOKEN=${token}\nnot: ${token}x\n`,
    );
    const findings = (await scanWith(createSecretsScanner(), await contextFor(fixture.dir))).filter(
      (f) => f.file === "azure.sh",
    );
    expect(keys(findings.filter((f) => f.ruleId === "secrets/azure-devops-token"))).toEqual([
      "secrets/azure-devops-token@azure.sh:1",
    ]);
    const found = find(findings, "secrets/azure-devops-token", "azure.sh");
    expect(found.severity).toBe("critical");
    expect(found.evidence).toBe(`${token.slice(0, 4)}…(84 chars)`);
    expectNoFakeValues(findings, [token]);
  });

  it("gives the same id for the same match on rescans", async () => {
    const first = await scanFixture();
    await fixture?.cleanup();
    const second = await scanFixture();
    expect(second.map((f) => f.id).sort()).toEqual(first.map((f) => f.id).sort());
  });
});

describe("secrets/generic-high-entropy", () => {
  async function scanFiles(files: Record<string, string>): Promise<Finding[]> {
    fixture = await materialize("secrets/app");
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(fixture.dir, file)), { recursive: true });
      await writeFile(path.join(fixture.dir, file), text);
    }
    const findings = await scanWith(createSecretsScanner(), await contextFor(fixture.dir));
    return findings.filter(
      (f) => f.ruleId === "secrets/generic-high-entropy" && (f.file ?? "") in files,
    );
  }

  it("reports a random value as high", async () => {
    const value = fakeSecret("generic-password", "app");
    const [finding] = await scanFiles({ "src/Mailer.php": `$c = ["api_key" => "${value}"];\n` });
    expect(finding?.severity).toBe("high");
  });

  it("does not report words, word lists, constant names or Name/1.0 strings", async () => {
    const findings = await scanFiles({
      "src/Oauth/Discovery.php": [
        "return [",
        "    'token_endpoint_auth_methods_supported' => AuthMethods::SUPPORTED_LIST,",
        "    'token_endpoint_auth_methods_supported' => self::TOKEN_AUTH_METHODS,",
        "];",
        "",
      ].join("\n"),
      "src/Http/Client.php": [
        "const PRODUCT_TOKEN = 'ParcelPilotAgent/1.0';",
        "const USER_AGENT_TOKEN = 'ParcelPilot/2.13.105';",
        "$defaults = ['password' => 'CorrectHorseBatteryStaple9'];",
        "$secret = 'Internationalization';",
        "",
      ].join("\n"),
    });
    expect(keys(findings)).toEqual([]);
  });
});

describe("findSecrets (102)", () => {
  it("applies the scanner's rules to text that is not on disk", () => {
    const ids = (file: string, text: string) => findSecrets(file, text).map((f) => f.ruleId);
    const token = fakeSecret("github-token");
    expect(ids("src/a.ts", `const t = "${token}";`)).toEqual(["secrets/github-token"]);
    expect(ids("k.pem", fakeSecret("private-key-pem"))).toEqual(["secrets/private-key"]);
    expect(ids("cert.p12", "\0")).toEqual(["secrets/private-key"]);
    expect(ids("server/db.js", `const k = "${fakeSecret("supabase-service-role-jwt")}";`)).toEqual([
      "supabase/secret-key-in-source",
    ]);
    expect(ids("logo.png", token)).toEqual([]);
    expect(ids("data", `\0${token}`)).toEqual([]);
    expect(ids("yarn.lock", token)).toEqual([]);
    expect(JSON.stringify(findSecrets("src/a.ts", token))).not.toContain(token);
    const npm = `//npm.example.com/:_authToken=${fakeSecret("generic-password", "npm")}\n`;
    expect(ids("web/.npmrc", npm)).toEqual(["secrets/npm-registry-token"]);
  });
});

describe("UTF-16 text (102)", () => {
  const token = fakeSecret("github-token");
  const line = `$t = "${token}" # čaj 語\r\n`;

  it.each([
    ["with its byte order mark", Buffer.from(`\ufeff${line}`, "utf16le")],
    ["without it", Buffer.from(line, "utf16le")],
    ["the other byte order", Buffer.from(`\ufeff${line}`, "utf16le").swap16()],
  ])("is scanned: %s", async (_what, bytes) => {
    expect(findSecrets("a.ps1", bytes.toString("utf8")).map((f) => f.ruleId)).toEqual([
      "secrets/github-token",
    ]);
    expect(isUncheckedBinary("a.ps1", bytes.toString("utf8"))).toBe(false);
    fixture = await materialize("secrets/app");
    await writeFile(path.join(fixture.dir, "a.ps1"), bytes);
    const findings = await scanWith(createSecretsScanner(), await contextFor(fixture.dir));
    expect(findings.filter((f) => f.file === "a.ps1").map((f) => f.ruleId)).toEqual([
      "secrets/github-token",
    ]);
  });

  it("tells which files are binary, and leaves key stores to their own rule", () => {
    expect(isUncheckedBinary("data", "\u0001\0\0\0\u0002\0\0\0")).toBe(true);
    expect(isUncheckedBinary("logo.png", "x")).toBe(true);
    expect(isUncheckedBinary("cert.p12", "\0")).toBe(false);
    expect(isUncheckedBinary("a.txt", "a")).toBe(false);
  });
});

describe("secrets/npm-registry-token", () => {
  async function scanFiles(files: Record<string, string>): Promise<Finding[]> {
    fixture = await materialize("secrets/app");
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(fixture.dir, file)), { recursive: true });
      await writeFile(path.join(fixture.dir, file), text);
    }
    const findings = await scanWith(createSecretsScanner(), await contextFor(fixture.dir));
    return findings.filter((f) => f.file !== undefined && Object.hasOwn(files, f.file));
  }

  it("reports a token written in .npmrc or .yarnrc.yml, naming the file and buildSecret", async () => {
    const token = fakeSecret("generic-password", "npm");
    const files = {
      ".npmrc": `@acme:registry=https://npm.example.com/\n//npm.example.com/:_authToken=${token}\n`,
      "apps/web/.yarnrc.yml": `nodeLinker: node-modules\nnpmAuthToken: "${token}"\n`,
    };
    const findings = await scanFiles(files);
    expect(keys(findings)).toEqual([
      "secrets/npm-registry-token@.npmrc:2",
      "secrets/npm-registry-token@apps/web/.yarnrc.yml:2",
    ]);
    for (const finding of findings) {
      expect(finding.severity).toBe("high");
      expect(finding.description).toContain(finding.file);
      expect(finding.remediation).toContain("buildSecret: true");
      expect(JSON.stringify(finding)).not.toContain(token);
    }
    for (const [file, text] of Object.entries(files)) {
      expect(holdsNpmToken(file, text), file).toBe(true);
    }
  });

  it("leaves a token read from a variable, a comment and other settings alone", async () => {
    const token = fakeSecret("generic-password", "npm");
    const files = {
      ".npmrc": `//npm.example.com/:_authToken=\${NPM_TOKEN}\n# _authToken=${token}\nengine-strict=true\n`,
      ".yarnrc.yml":
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn's own syntax, not a template.
        'npmAuthToken: "${NPM_TOKEN:-}"\nnpmRegistryServer: "https://npm.example.com"\n',
      "docs/setup.md": `_authToken=${token}\n`,
    };
    const findings = await scanFiles(files);
    // The comment's own token is still a guess of the generic rule.
    expect(keys(findings.filter((f) => f.ruleId !== "secrets/generic-high-entropy"))).toEqual([]);
    expect(holdsNpmToken(".npmrc", files[".npmrc"])).toBe(false);
    expect(holdsNpmToken(".yarnrc.yml", files[".yarnrc.yml"])).toBe(false);
  });

  it("keeps a known token's own finding and severity, and drops only the generic guess", async () => {
    const github = fakeSecret("github-token");
    const findings = await scanFiles({
      ".npmrc": `//npm.pkg.github.com/:_authToken=${github}\n`,
      "web/.npmrc": `//npm.example.com/:_authToken=${fakeSecret("generic-password", "npm")}\n`,
    });
    expect(findings.map((f) => `${f.severity} ${f.ruleId}@${f.file}`).sort()).toEqual([
      "critical secrets/github-token@.npmrc",
      "high secrets/npm-registry-token@web/.npmrc",
    ]);
  });

  it("reports npm's and Yarn's logins, and a token given as a variable's fallback", async () => {
    const secret = fakeSecret("generic-password", "npm");
    const basic = Buffer.from(`ci:${secret}`).toString("base64");
    const files = {
      ".npmrc": `//npm.example.com/:_auth=${basic}\n//npm.example.org/:_password="${basic}"\n`,
      "web/.yarnrc.yml": `npmAuthToken: "\${NPM_TOKEN:-${secret}}"\nnpmAuthIdent: "ci:${secret}"\n`,
    };
    const findings = await scanFiles(files);
    expect(keys(findings)).toEqual([
      "secrets/npm-registry-token@.npmrc:1",
      "secrets/npm-registry-token@.npmrc:2",
      "secrets/npm-registry-token@web/.yarnrc.yml:1",
      "secrets/npm-registry-token@web/.yarnrc.yml:2",
    ]);
    expect(JSON.stringify(findings)).not.toContain(secret);
    expect(JSON.stringify(findings)).not.toContain(basic);
    for (const [file, text] of Object.entries(files)) {
      expect(holdsNpmToken(file, text), file).toBe(true);
    }
    for (const text of [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: npm's own syntax, not a template.
      "//npm.example.com/:_auth=${NPM_AUTH}\n",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn's own syntax, not a template.
      'npmAuthToken: "${NPM_TOKEN-none}"\n',
      "always-auth=true\nauth-type=legacy\n",
    ]) {
      expect(holdsNpmToken(".npmrc", text), text).toBe(false);
    }
  });

  it("reports what is written in Bun's bunfig.toml, in each way Bun takes it", async () => {
    const secret = fakeSecret("generic-password", "npm");
    const files = {
      "bunfig.toml": [
        "[install]",
        `registry = { url = "https://npm.example.com", token = "${secret}" }`,
        "[install.scopes]",
        `acme = { username = "ci", password = '${secret}', url = "https://npm.example.com/#a" }`,
        `other = "https://ci:${secret}@npm.example.org/"`,
        '[install.scopes."@third"]',
        `"token" = "${secret}" # the token`,
        "",
      ].join("\n"),
      "apps/web/.bunfig.toml": `[install.registry]\ntoken = "${secret}"\n`,
    };
    const findings = await scanFiles(files);
    expect(keys(findings)).toEqual([
      "secrets/npm-registry-token@apps/web/.bunfig.toml:2",
      "secrets/npm-registry-token@bunfig.toml:2",
      "secrets/npm-registry-token@bunfig.toml:4",
      "secrets/npm-registry-token@bunfig.toml:7",
      // The password in an address has a rule of its own, for any file.
      "secrets/url-credentials@bunfig.toml:5",
    ]);
    for (const { remediation, ruleId } of findings) {
      if (ruleId !== "secrets/npm-registry-token") continue;
      expect(remediation).toContain("read it from a variable ($NPM_TOKEN)");
    }
    for (const [file, text] of Object.entries(files)) {
      expect(holdsNpmToken(file, text), file).toBe(true);
    }
    const address = `[install]\nregistry = "https://ci:${secret}@npm.example.org/"\n`;
    expect(holdsNpmToken("bunfig.toml", address)).toBe(true);
    expect(JSON.stringify(findings)).not.toContain(secret);
  });

  it("leaves bunfig.toml's variables, comments and other settings alone", () => {
    const secret = fakeSecret("generic-password", "npm");
    for (const text of [
      'registry = { url = "https://npm.example.com", token = "$NPM_TOKEN" }',
      'acme = { username = "ci", password = "$npm_password" }',
      'registry = "https://ci:$NPM_TOKEN@npm.example.com/"',
      `# token = "${secret}"`,
      `registry = "https://npm.example.com/" # was { token = "${secret}" }`,
      'token = ""',
      'preload = ["./token.ts"]\nfrozenLockfile = true',
    ]) {
      expect(holdsNpmToken("bunfig.toml", text), text).toBe(false);
    }
  });

  it("finds each other way a program reads a credential, on its line", () => {
    const secret = fakeSecret("generic-password", "npm");
    const at = (file: string, text: string) => npmTokens(file, text);
    const value = (line: number, held = secret) => [{ line, secret: held, form: "value" }];
    const address = (line: number) => [{ line, secret, form: "address" }];
    for (const [file, text, expected] of [
      [".npmrc", `a=b\n"//npm.example.com/:_authToken"="${secret}"\n`, value(2)],
      [".npmrc", `'//npm.example.com/:_password' = ${secret}\n`, value(1)],
      [".npmrc", `//npm.example.com/:_authToken[]=${secret}\n`, value(1)],
      [".npmrc", `# old\r//npm.example.com/:_authToken=${secret}\r`, value(1)],
      [".npmrc", `registry=https://ci:${secret}@npm.example.com/\n`, address(1)],
      [".yarnrc", `lastUpdateCheck 1\n"//npm.example.com/:_authToken" "${secret}"\n`, value(2)],
      [".yarnrc", `//npm.example.com/:_authToken ${secret}\n`, value(1)],
      [".yarnrc", `registry "https://ci:${secret}@npm.example.com/"\n`, address(1)],
      [".yarnrc.yml", `npmAuthToken: >-\n  ${secret}\n`, value(2)],
      [".yarnrc.yml", `npmAuthToken:\n  ${secret}\n`, value(2)],
      [".yarnrc.yml", `npmAuthToken: &token ${secret}\n`, value(1)],
      [".yarnrc.yml", `npmAuthToken: !!str ${secret}\n`, value(1)],
      [".yarnrc.yml", `? npmAuthToken\n: ${secret}\n`, value(2)],
      [".yarnrc.yml", `npmAuthIdent: ci:a,#}${secret}\n`, value(1, `ci:a,#}${secret}`)],
      [".yarnrc.yml", `npmScopes: { acme: { npmAuthToken: ${secret} } }\n`, value(1)],
      [".yarnrc.yml", `npmRegistryServer: "https://ci:${secret}@npm.example.com"\n`, address(1)],
      // Not valid YAML: its lines are looked at.
      [".yarnrc.yml", `a: [\nnpmAuthToken: ${secret}\n`, value(2)],
      ["bunfig.toml", `[install.registry]\ntoken = """${secret}"""\n`, value(2)],
      ["bunfig.toml", `[install.registry]\ntoken = '''\n${secret}'''\n`, value(3)],
      [
        "bunfig.toml",
        `[install]\nregistry = """https://ci:${secret}@npm.example.com/"""\n`,
        address(2),
      ],
    ] as const) {
      expect(at(file, text), `${file}: ${text}`).toEqual(expected);
    }
  });

  it("leaves variables, comments and other settings of those files alone", () => {
    const secret = fakeSecret("generic-password", "npm");
    for (const [file, text] of [
      [".npmrc", `; //npm.example.com/:_authToken=${secret}\n`],
      [".npmrc", "registry=https://npm.example.com/\n//npm.example.com/:username=ci\n"],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: npm's own syntax, not a template.
      [".npmrc", "registry=https://ci:${NPM_TOKEN}@npm.example.com/\n"],
      [".yarnrc", 'registry "https://npm.example.com/"\nyarn-path ".yarn/releases/yarn.js"\n'],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Yarn's own syntax, not a template.
      [".yarnrc.yml", "npmAuthToken: >-\n  ${NPM_TOKEN}\n"],
      [".yarnrc.yml", `# npmAuthToken: ${secret}\nnpmAlwaysAuth: true\nnpmAuthToken: ""\n`],
      ["bunfig.toml", '[install.registry]\ntoken = """$NPM_TOKEN"""\n'],
    ] as const) {
      expect(npmTokens(file, text), `${file}: ${text}`).toEqual([]);
    }
  });

  it.skipIf(findExecutable("git") === undefined)(
    "says a token in a file git doesn't track is only on this computer",
    async () => {
      const line = `//npm.example.com/:_authToken=${fakeSecret("generic-password", "npm")}\n`;
      fixture = await materialize("secrets/app");
      const { dir } = fixture;
      for (const folder of [".", "web", "module", "nested"]) {
        await mkdir(path.join(dir, folder), { recursive: true });
        await writeFile(path.join(dir, folder, ".npmrc"), line);
      }
      // Two repositories inside this one: a submodule, which commits its own, and one that is no
      // part of it.
      for (const folder of ["module", "nested"]) {
        await gitIn(
          dir,
          path.join(dir, folder),
          ["init", "-q"],
          ["add", "-A"],
          ["commit", "-q", "-m", "a"],
        );
      }
      await writeFile(
        path.join(dir, ".gitmodules"),
        '[submodule "module"]\n\tpath = module\n\turl = ../module\n',
      );
      await gitIn(dir, dir, ["init", "-q"], ["add", "web/.npmrc", "module", ".gitmodules"]);
      const context = await contextFor(dir, isolatedGit(dir));
      const findings = await scanWith(createSecretsScanner(), context);
      const own = find(findings, "secrets/npm-registry-token", ".npmrc");
      expect(own.severity).toBe("high");
      expect(own.description).toBe(
        ".npmrc holds a package registry's token. Git doesn't track the file: unless it was committed before, the token is only on this computer, and an image built from the repository doesn't have it.",
      );
      expect(own.remediation).toMatch(
        /^Add \.npmrc to \.gitignore, so the token is never committed\. If it was committed before, revoke the token at the registry and make a new one\./,
      );
      expect(own.remediation).toContain("buildSecret: true");
      const anyone = "Anyone with a copy of the repository";
      const tracked = find(findings, "secrets/npm-registry-token", "web/.npmrc");
      expect(tracked.description).toContain(anyone);
      expect(tracked.remediation).toMatch(/^Revoke the token at the registry and make a new one\./);
      const submodule = find(findings, "secrets/npm-registry-token", "module/.npmrc");
      expect(submodule.description).toContain(anyone);
      expect(findings.filter((finding) => finding.file?.startsWith("nested/"))).toEqual([]);
      // Without git to ask, when it can't say, and in Git's history, it may be in every copy.
      for (const runner of [undefined, gitRunner(["web/.npmrc"])]) {
        const unknown = await scanWith(createSecretsScanner(), await contextFor(dir, runner));
        expect(find(unknown, "secrets/npm-registry-token", ".npmrc").description).toContain(anyone);
      }
      expect(findSecrets(".npmrc", line)[0]?.description).toContain(anyone);
    },
  );

  it("reports a settings file git tracks that .gitignore matches", async () => {
    const secret = fakeSecret("generic-password", "npm");
    fixture = await materialize("secrets/app");
    await writeFile(path.join(fixture.dir, ".gitignore"), ".npmrc\n");
    await writeFile(path.join(fixture.dir, ".npmrc"), `//npm.example.com/:_authToken=${secret}\n`);
    const context = await contextFor(fixture.dir);
    expect(context.files).not.toContain(".npmrc");
    const tracked = { ...context, gitTracked: new Set([...(context.gitTracked ?? []), ".npmrc"]) };
    const findings = await scanWith(createSecretsScanner(), tracked);
    expect(keys(findings)).toContain("secrets/npm-registry-token@.npmrc:1");
  });
});
