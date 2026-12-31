import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeSecret, tempDir } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { filesUnder } from "./fakes";
import { EnvRedaction } from "./redaction";

const token = fakeSecret("generic-password", "agent-token");
const appSecret = fakeSecret("generic-password", "app-env");
const railsKey = fakeSecret("generic-password", "rails").replace(/[^A-Za-z0-9]/g, "");
const laravelKey = `base64:${fakeSecret("generic-password", "laravel")}`;
const quoted = fakeSecret("generic-password", "quoted");
const dbPassword = fakeSecret("generic-password", "db-env");
const firstLine = fakeSecret("generic-password", "first-line");
const secondLine = fakeSecret("generic-password", "second-line");

async function envDir(): Promise<{ root: string; env: string }> {
  const root = await tempDir("agent-redaction-");
  const env = join(root, "env");
  await mkdir(env);
  return { root, env };
}

function appEnv(): string {
  return [
    `SESSION_SIGNING=${appSecret}`,
    `SECRET_KEY_BASE=${railsKey}`,
    `APP_KEY=${laravelKey}`,
    `QUOTED='${quoted}'`,
    `MULTI="${firstLine}\\n${secondLine}"`,
    "RAILS_ENV=production",
    "SHORT=abc1234",
    "APP_URL=https://example.com",
    "ALLOWED_HOSTS=example.com,www.example.com",
    "DJANGO_CSRF_TRUSTED_ORIGINS=https://example.com",
    "# a comment",
    "",
  ].join("\n");
}

/** The leak check over everything redacted. */
function expectNoLeak(text: string, secrets: string[]): void {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

describe("EnvRedaction", () => {
  it("masks every value of every env file and the token, whatever the variable's name", async () => {
    const { root, env } = await envDir();
    await writeFile(join(env, "app.env"), appEnv());
    await writeFile(join(env, "db.env"), `POSTGRES_PASSWORD=${dbPassword}\n`);
    const files = filesUnder(root);
    const redaction = new EnvRedaction(files, token);

    await redaction.refresh();

    const printed = [
      `token ${token}`,
      `signing ${appSecret}`,
      `rails ${railsKey}`,
      `laravel ${laravelKey}`,
      `quoted ${quoted}`,
      `first ${firstLine}`,
      `second ${secondLine}`,
      `db ${dbPassword}`,
    ].join("\n");
    const masked = redaction.redact(printed);
    expectNoLeak(masked, [token, appSecret, railsKey, laravelKey, quoted, firstLine, dbPassword]);
    expectNoLeak(masked, [secondLine]);
    expect(masked).toContain("[REDACTED:SECRET_KEY_BASE]");
    expect(masked).toContain("[REDACTED:POSTGRES_PASSWORD]");
    expect(files.opened.every((path) => path.startsWith("/run/opscrew/env"))).toBe(true);
  });

  it("masks a value one of whose characters Docker split between two parts of a line", async () => {
    const { root, env } = await envDir();
    await writeFile(join(env, "app.env"), "SESSION_SIGNING=sëssion-€-välue\n");
    const redaction = new EnvRedaction(filesUnder(root), token);
    await redaction.refresh();
    const split = "s\uFFFD\uFFFDssion-€-välue then sëssion-\uFFFD\uFFFD\uFFFD-välue";
    expect(redaction.redact(split)).toBe(
      "[REDACTED:SESSION_SIGNING] then [REDACTED:SESSION_SIGNING]",
    );
  });

  it("leaves the app's own address and values under 8 characters alone", async () => {
    const { root, env } = await envDir();
    await writeFile(join(env, "app.env"), appEnv());
    const redaction = new EnvRedaction(filesUnder(root), token);
    await redaction.refresh();

    const line = "GET https://example.com/ host example.com,www.example.com abc1234";
    expect(redaction.redact(line)).toBe(line);
    // A value is a value, whatever it says: the agent can't tell a secret from a setting.
    expect(redaction.redact("starting in production")).toBe("starting in [REDACTED:RAILS_ENV]");
  });

  it("leaves Symfony's DEFAULT_URI alone, as APP_URL, but not a prefixed one", async () => {
    const { root, env } = await envDir();
    await writeFile(
      join(env, "app.env"),
      "DEFAULT_URI=https://symfony.example.org\nOTHER_DEFAULT_URI=https://other.example.org\n",
    );
    const redaction = new EnvRedaction(filesUnder(root), token);
    await redaction.refresh();

    expect(redaction.redact("router at https://symfony.example.org")).toBe(
      "router at https://symfony.example.org",
    );
    expect(redaction.redact("other at https://other.example.org")).toBe(
      "other at [REDACTED:OTHER_DEFAULT_URI]",
    );
  });

  it("masks the query of a kamal-proxy request line, also in a line cut short", async () => {
    const { root, env } = await envDir();
    await writeFile(join(env, "app.env"), "RAILS_ENV=production\n");
    const redaction = new EnvRedaction(filesUnder(root), token);
    await redaction.refresh();
    const once = fakeSecret("generic-password", "one-time");
    const request = (query: string) =>
      JSON.stringify({ msg: "Request", path: "/", request_id: "a1", status: 200, query });

    for (const query of [`token=${once}`, `a="${once}"\\x`, `a=1&t=${once}`]) {
      expect(redaction.redact(request(query))).toBe(request("<opscrew:query>"));
    }
    const escaped = request(`a=1&t=${once}`).replaceAll("&", "\\u0026");
    expect(redaction.redact(escaped)).toBe(request("<opscrew:query>"));
    const cut = request(`t=${once}\\${once}`);
    for (const end of [cut.indexOf(once) + 4, cut.indexOf("\\\\") + 1]) {
      const masked = redaction.redact(cut.slice(0, end));
      expect(masked).toBe(`${cut.slice(0, cut.indexOf('"query":"') + 9)}<opscrew:query>`);
    }
    expect(redaction.redact(request(""))).toBe(request(""));
    // A line the proxy's own filter masked already stays as it is.
    expect(redaction.redact(request("<opscrew:query>"))).toBe(request("<opscrew:query>"));
  });

  it("leaves an app's own query field alone, such as GraphQL's", async () => {
    const { root, env } = await envDir();
    await writeFile(join(env, "app.env"), "RAILS_ENV=production\n");
    const redaction = new EnvRedaction(filesUnder(root), token);
    await redaction.refresh();
    for (const line of [
      JSON.stringify({ msg: "graphql", query: "{ orders { id } }" }),
      JSON.stringify({ msg: "Request", query: "{ orders { id } }" }),
      JSON.stringify({ request_id: "a1", query: "{ orders { id } }" }),
    ]) {
      expect(redaction.redact(line)).toBe(line);
    }
  });

  it("reads a file again when it changes, and keeps masking its old values", async () => {
    const { root, env } = await envDir();
    const file = join(env, "app.env");
    await writeFile(file, `SESSION_SIGNING=${appSecret}\n`);
    const files = filesUnder(root);
    const redaction = new EnvRedaction(files, token);
    await redaction.refresh();
    const reads = () => files.opened.filter((path) => path === "/run/opscrew/env/app.env").length;
    const before = reads();

    await redaction.refresh();
    const changed = fakeSecret("generic-password", "rotated");
    expect(redaction.redact(changed)).toBe(changed);

    await writeFile(file, `SESSION_SIGNING=${changed}\n`);
    await utimes(file, new Date("2026-11-26T11:00:00Z"), new Date("2026-11-26T11:00:00Z"));
    await redaction.refresh();

    expect(reads()).toBeGreaterThan(before);
    expectNoLeak(redaction.redact(`${changed} ${appSecret}`), [changed, appSecret]);
  });

  it("cuts a capped line short of every value its end could have split", async () => {
    const { root, env } = await envDir();
    const url = `postgres://shop:${dbPassword}@db:5432/shop`;
    await writeFile(join(env, "app.env"), `SESSION_SIGNING=${appSecret}\nDATABASE_URL=${url}\n`);
    const redaction = new EnvRedaction(filesUnder(root), token);
    await redaction.refresh();

    // The cap cut the fourth copy: the whole copies before it stay.
    expect(redaction.withoutSplitValue(`${appSecret.repeat(3)}${appSecret.slice(0, 10)}`)).toBe(
      appSecret.repeat(3),
    );
    // A value cut after a shorter one inside it goes whole, the shorter one too.
    expect(redaction.withoutSplitValue(`db ${url.slice(0, url.indexOf("@") + 3)}`)).toBe("db ");
    // The token, and an end that holds no part of a value, as it is.
    expect(redaction.withoutSplitValue(`auth ${token.slice(0, 12)}`)).toBe("auth ");
    expect(redaction.withoutSplitValue(`signing ${appSecret} done`)).toBe(
      `signing ${appSecret} done`,
    );
  });

  it("names a file it can't read, and still reads the others", async () => {
    const { root, env } = await envDir();
    await mkdir(join(env, "broken.env"));
    await writeFile(join(env, "db.env"), `POSTGRES_PASSWORD=${dbPassword}\n`);
    const redaction = new EnvRedaction(filesUnder(root), token);

    await expect(redaction.refresh()).rejects.toThrow(/can't read broken\.env/);
    expectNoLeak(redaction.redact(dbPassword), [dbPassword]);
  });

  it("refuses to start without its env folder", async () => {
    const root = await tempDir("agent-redaction-");
    const redaction = new EnvRedaction(filesUnder(root), token);

    await expect(redaction.refresh()).rejects.toThrow(/env files/);
    expectNoLeak(redaction.redact(token), [token]);
  });
});
