import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeSecret } from "@opscrew/core/testing";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { dotenvLine } from "../shared/app-env";
import {
  type FakeSmtp,
  type FakeSmtpOptions,
  fakeSmtp,
  testCertificates,
} from "./__fixtures__/smtp";
import { mailTestScript } from "./smtp-script";

const TO = "ana@example.com";
const FROM = "no-reply@shop.example.com";
const USER = "shop-mailer";
const PASS = `${fakeSecret("generic-password")} '"$\\ü`;

const trusted = testCertificates("localhost");
let dir: string;
let caFile: string;
let server: FakeSmtp | undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "opscrew-mail-"));
  caFile = join(dir, "ca.pem");
  await writeFile(caFile, trusted.ca);
});
afterAll(() => rm(dir, { recursive: true, force: true }));
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** The value of an env file's line, which the container gets as it stands there. */
const raw = (value: string) => dotenvLine("X", value).slice(2);

interface Run {
  tls?: "implicit" | "starttls";
  env?: Record<string, string>;
  login?: boolean;
  limitMs?: number;
}

/** Runs the script as the container does: from standard input, with the settings around it. */
async function run(port: number, o: Run = {}) {
  const child = spawn(process.execPath, ["-"], {
    env: {
      ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot }),
      NODE_EXTRA_CA_CERTS: caFile,
      MAIL_HOST: "localhost",
      MAIL_PORT: String(port),
      MAIL_FROM: raw(`Shop <${FROM}>`),
      MAIL_USERNAME: USER,
      MAIL_PASSWORD: raw(PASS),
      ...o.env,
    },
    windowsHide: true,
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  child.stdin.end(
    mailTestScript({
      to: TO,
      tls: o.tls ?? "starttls",
      login: o.login ?? true,
      ...(o.limitMs === undefined ? {} : { limitMs: o.limitMs }),
    }),
  );
  await new Promise((resolve) => child.on("close", resolve));
  // Nothing but the answer is ever printed.
  expect(output.trim().split("\n")).toHaveLength(1);
  for (const hidden of [TO, FROM, USER, PASS, "localhost", "Test email"]) {
    expect(output).not.toContain(hidden);
  }
  return JSON.parse(output);
}

async function start(options: Partial<FakeSmtpOptions> = {}) {
  server = await fakeSmtp({ tls: "starttls", cert: trusted.cert, key: trusted.key, ...options });
  return server;
}

describe("the mail test's script", () => {
  it.each(["starttls", "implicit"] as const)("sends one fixed email over %s", async (mode) => {
    const { port, lines } = await start({ tls: mode });
    expect(await run(port, { tls: mode })).toEqual({ stage: "send", ok: true, code: 250 });
    const encrypted = lines.filter((line) => line.encrypted).map((line) => line.text);
    const plain = lines.filter((line) => !line.encrypted).map((line) => line.text);
    // Before TLS only the greeting and STARTTLS go out.
    expect(plain.map((line) => line.split(" ")[0])).toEqual(
      mode === "starttls" ? ["EHLO", "STARTTLS"] : [],
    );
    const login = Buffer.from(`\0${USER}\0${PASS}`, "utf8").toString("base64");
    expect(encrypted).toContain(`AUTH PLAIN ${login}`);
    expect(encrypted).toContain(`MAIL FROM:<${FROM}>`);
    expect(encrypted.filter((line) => line.startsWith("RCPT TO:"))).toEqual([`RCPT TO:<${TO}>`]);
    expect(encrypted).toContain("Subject: Test email from OpsCrew");
    expect(encrypted.filter((line) => line === "DATA")).toHaveLength(1);
  });

  it("logs in with AUTH LOGIN where the server has no PLAIN", async () => {
    const { port, lines } = await start({ offers: ["STARTTLS", "AUTH LOGIN"] });
    expect(await run(port)).toEqual({ stage: "send", ok: true, code: 250 });
    expect(lines.map((line) => line.text)).toContain(Buffer.from(PASS, "utf8").toString("base64"));
  });

  it("sends without a login when none is asked for", async () => {
    const { port, lines } = await start();
    expect(await run(port, { login: false })).toEqual({ stage: "send", ok: true, code: 250 });
    expect(lines.some((line) => line.text.startsWith("AUTH"))).toBe(false);
  });

  it("stops at dns for a name nothing answers to", async () => {
    expect(await run(25, { env: { MAIL_HOST: "mail.invalid" } })).toEqual({
      stage: "dns",
      ok: false,
    });
  });

  it("stops at connect for a closed port, and with the code of a server that turns it away", async () => {
    const closed = await start();
    await closed.close();
    expect(await run(closed.port)).toEqual({ stage: "connect", ok: false });
    const { port } = await start({ answers: { greeting: "554 5.7.1 blocked, ana@example.com" } });
    expect(await run(port)).toEqual({ stage: "connect", ok: false, code: 554 });
  });

  it("stops at the stage it is in when its time is up", async () => {
    const { port } = await start({ silent: true });
    expect(await run(port, { limitMs: 1_500 })).toEqual({ stage: "connect", ok: false });
  });

  it("never logs in or sends without TLS", async () => {
    for (const [options, answer] of [
      [{ offers: ["AUTH PLAIN LOGIN"] }, { stage: "tls", ok: false }],
      [{ answers: { STARTTLS: "454 not now" } }, { stage: "tls", ok: false, code: 454 }],
    ] as const) {
      const { port, lines, close } = await start(options as Partial<FakeSmtpOptions>);
      expect(await run(port)).toEqual(answer);
      expect(lines.some((line) => /^(?:AUTH|MAIL|RCPT|DATA)/.test(line.text))).toBe(false);
      await close();
    }
  });

  it("stops at tls for a plain server on an implicit port, and for a wrong certificate", async () => {
    const plain = await start({ tls: "starttls" });
    expect(await run(plain.port, { tls: "implicit", limitMs: 5_000 })).toMatchObject({
      stage: "tls",
      ok: false,
    });
    await plain.close();
    // Signed by nobody this computer trusts, then trusted but for another name.
    for (const other of [testCertificates("localhost"), { ...trusted, ...otherName() }]) {
      for (const mode of ["starttls", "implicit"] as const) {
        const { port, lines, close } = await start({ tls: mode, cert: other.cert, key: other.key });
        expect(await run(port, { tls: mode })).toEqual({ stage: "tls", ok: false });
        expect(lines.some((line) => /^(?:AUTH|MAIL)/.test(line.text))).toBe(false);
        await close();
      }
    }
  });

  it("gives a distant server five seconds for each of its addresses", async () => {
    const { port } = await start();
    const seen = join(dir, "options.json");
    const watch = join(dir, "watch.cjs");
    await writeFile(
      watch,
      `const net = require("node:net");
const connect = net.connect;
net.connect = (options, ...rest) => {
  require("node:fs").writeFileSync(process.env.SEEN, JSON.stringify(options));
  return connect(options, ...rest);
};
`,
    );
    const env = { NODE_OPTIONS: `--require "${watch.replaceAll("\\", "/")}"`, SEEN: seen };
    expect(await run(port, { env })).toMatchObject({ ok: true });
    expect(JSON.parse(await readFile(seen, "utf8"))).toMatchObject({
      autoSelectFamilyAttemptTimeout: 5000,
    });
  });

  it("stops at connect, not at auth, when the server refuses the greeting", async () => {
    const { port } = await start({ answers: { "EHLO over TLS": "550 not you" } });
    expect(await run(port, { login: false })).toEqual({ stage: "connect", ok: false, code: 550 });
  });

  it("stops at send without a code when the server goes away after the text", async () => {
    const { port } = await start({ hangsUpAt: "message" });
    expect(await run(port)).toEqual({ stage: "send", ok: false });
  });

  it("stops at auth with the server's code, or without one when it offers no login it knows", async () => {
    const refused = await start({ answers: { AUTH: "535 5.7.8 shop-mailer: wrong password" } });
    expect(await run(refused.port)).toEqual({ stage: "auth", ok: false, code: 535 });
    await refused.close();
    const { port } = await start({ offers: ["STARTTLS", "AUTH CRAM-MD5"] });
    expect(await run(port)).toEqual({ stage: "auth", ok: false });
  });

  it.each([
    ["MAIL", "553 not your address"],
    ["RCPT", "550 no such user"],
    ["DATA", "451 try later"],
    ["message", "554 spam"],
  ])("stops at send when the server refuses %s", async (word, answer) => {
    const { port } = await start({ answers: { [word]: answer } });
    expect(await run(port)).toEqual({ stage: "send", ok: false, code: Number(answer.slice(0, 3)) });
  });

  it("names the settings that are missing or can't be used, never their values", async () => {
    expect(
      await run(587, {
        env: {
          MAIL_HOST: "",
          MAIL_PORT: "smtp",
          MAIL_FROM: raw("Shop\r\nBcc: x"),
          MAIL_PASSWORD: "",
        },
      }),
    ).toEqual({ settings: ["host", "port", "from", "password"] });
  });
});

/** A certificate the script's authority signed for another name. */
function otherName() {
  const other = testCertificates("other.test");
  return { cert: other.cert, key: other.key };
}
