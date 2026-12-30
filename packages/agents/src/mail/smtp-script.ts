/**
 * The program of `opscrew mail test`: it runs in a throwaway container from standard input, sends
 * one email with a fixed subject and text through the app's own mail settings, and prints one line
 * of JSON. The line holds the stage it came to, whether it worked and the mail server's three-digit
 * code, never the server's text, the login or an address. It sends nothing without TLS, and the
 * server's certificate must be valid for its name.
 */

/** How far a mail test came: `send` with `ok` is a message the mail server took. */
export const MAIL_TEST_STAGES = ["dns", "connect", "tls", "auth", "send"] as const;

/** The settings it reads, each from the variable {@link mailSettingVariable} names. */
export const MAIL_SETTINGS = ["host", "port", "from", "username", "password"] as const;
export type MailSetting = (typeof MAIL_SETTINGS)[number];

/** The container's variable for a setting. */
export const mailSettingVariable = (setting: MailSetting): string =>
  `MAIL_${setting.toUpperCase()}`;

/** `implicit`: TLS from the first byte (port 465). `starttls`: plain until STARTTLS (587). */
export type MailTls = "implicit" | "starttls";

/** An email address in ASCII, without a name, quotes or anything SMTP or a header reads apart. */
export const MAIL_ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])$/;

/** How long the whole test may take. */
export const MAIL_TEST_LIMIT_MS = 30_000;

export interface MailTestScriptInput {
  to: string;
  tls: MailTls;
  /** Log in with the username and password settings. */
  login: boolean;
  limitMs?: number;
}

const PROGRAM = String.raw`
const net = require("node:net");
const tls = require("node:tls");
const { lookup } = require("node:dns/promises");
const { randomUUID } = require("node:crypto");

let stage = "dns";
let answered = false;
const answer = (line) => {
  if (answered) return;
  answered = true;
  process.stdout.write(JSON.stringify(line) + "\n", () => process.exit(0));
};
const failed = (code) => answer({ stage, ok: false, ...(code === undefined ? {} : { code }) });
setTimeout(() => failed(), LIMIT_MS);
process.on("uncaughtException", () => failed());

// A value as its line of the app's env file has it: plain, or quoted as OpsCrew writes it.
const setting = (name) => {
  const raw = process.env["MAIL_" + name.toUpperCase()] || "";
  const quote = raw.length > 1 && raw.at(-1) === raw[0] ? raw[0] : "";
  if (quote === "'") return raw.slice(1, -1);
  if (quote !== '"') return raw;
  return raw.slice(1, -1).replace(/\\([\\"n])|\$\$/g, (_all, escaped) =>
    escaped === undefined ? "$" : escaped === "n" ? "\n" : escaped,
  );
};

class Refused extends Error {
  constructor(code) {
    super("refused");
    this.code3 = code;
  }
}

// Reads a server's answers one by one; its text goes no further than here.
const session = (socket) => {
  let text = "";
  let closed = false;
  let wake = () => {};
  const onData = (chunk) => {
    text += chunk.toString("latin1");
    if (text.length > 65536) socket.destroy();
    wake();
  };
  const onClose = () => {
    closed = true;
    wake();
  };
  socket.on("data", onData);
  socket.on("close", onClose);
  socket.on("error", onClose);
  const reply = async () => {
    for (;;) {
      const found = /^(?:\d{3}-[^\n]*\n)*(\d{3})(?: [^\n]*)?\r?\n/.exec(text);
      if (found !== null) {
        text = text.slice(found[0].length);
        return { code: Number(found[1]), text: found[0] };
      }
      if (closed) throw new Error("closed");
      await new Promise((resolve) => {
        wake = resolve;
      });
    }
  };
  const expect = async (...codes) => {
    const got = await reply();
    if (!codes.includes(got.code)) throw new Refused(got.code);
    return got;
  };
  return {
    expect,
    say: (line, ...codes) => {
      socket.write(line + "\r\n");
      return expect(...codes);
    },
    // Hands the bare socket on; what came unasked before TLS counts for nothing.
    release: () => {
      socket.off("data", onData);
      if (text !== "") throw new Error("unasked");
    },
  };
};

const connect = (host, port) =>
  new Promise((resolve, reject) => {
    // Node gives each of a name's addresses 250 ms by default, too short for a distant server.
    const socket = net.connect({ host, port, autoSelectFamilyAttemptTimeout: 5000 });
    socket.once("connect", () => resolve(socket));
    socket.on("error", reject);
  });

const secure = (socket, host) =>
  new Promise((resolve, reject) => {
    const encrypted = tls.connect({
      socket,
      host,
      ...(net.isIP(host) === 0 ? { servername: host } : {}),
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });
    encrypted.once("secureConnect", () =>
      encrypted.authorized ? resolve(encrypted) : reject(new Error("certificate")),
    );
    encrypted.on("error", reject);
    encrypted.once("close", () => reject(new Error("closed")));
  });

const base64 = (text) => Buffer.from(text, "utf8").toString("base64");

const run = async () => {
  const host = setting("host");
  const port = Number(setting("port"));
  const named = /<([^<>]*)>\s*$/.exec(setting("from"));
  const from = named === null ? setting("from").trim() : named[1];
  const username = setting("username");
  const password = setting("password");
  const wrong = [
    ...(/^[A-Za-z0-9][A-Za-z0-9.:_-]*$/.test(host) ? [] : ["host"]),
    ...(Number.isInteger(port) && port > 0 && port < 65536 ? [] : ["port"]),
    ...(ADDRESS.test(from) ? [] : ["from"]),
    ...(LOGIN && username === "" ? ["username"] : []),
    ...(LOGIN && password === "" ? ["password"] : []),
  ];
  if (wrong.length > 0) return answer({ settings: wrong });
  const domain = from.slice(from.lastIndexOf("@") + 1);

  await lookup(host);
  stage = "connect";
  let socket = await connect(host, port);
  if (TLS === "starttls") {
    const plain = session(socket);
    await plain.expect(220);
    const offers = await plain.say("EHLO " + domain, 250);
    stage = "tls";
    if (!/^250[- ]STARTTLS\s*$/im.test(offers.text)) throw new Error("no STARTTLS");
    await plain.say("STARTTLS", 220);
    plain.release();
  } else stage = "tls";
  socket = await secure(socket, host);
  const server = session(socket);
  stage = "connect";
  if (TLS === "implicit") await server.expect(220);
  const offers = await server.say("EHLO " + domain, 250);
  if (LOGIN) {
    stage = "auth";
    const line = /^250[- ]AUTH[ =]([^\r\n]*)/im.exec(offers.text);
    const ways = (line === null ? "" : line[1]).toUpperCase().split(/\s+/);
    if (ways.includes("PLAIN")) {
      await server.say("AUTH PLAIN " + base64("\0" + username + "\0" + password), 235);
    } else if (ways.includes("LOGIN")) {
      await server.say("AUTH LOGIN", 334);
      await server.say(base64(username), 334);
      await server.say(base64(password), 235);
    } else throw new Error("no login");
  }
  stage = "send";
  await server.say("MAIL FROM:<" + from + ">", 250);
  await server.say("RCPT TO:<" + TO + ">", 250, 251);
  await server.say("DATA", 354);
  const taken = await server.say(
    [
      "From: <" + from + ">",
      "To: <" + TO + ">",
      "Subject: Test email from OpsCrew",
      "Date: " + new Date().toUTCString().replace("GMT", "+0000"),
      "Message-ID: <" + randomUUID() + "@" + domain + ">",
      "Auto-Submitted: auto-generated",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "This is a test email. Your app's settings for sending mail work.",
      "",
      "Someone who manages the app asked OpsCrew to send it. You don't need to answer.",
      ".",
    ].join("\r\n"),
    250,
  );
  socket.write("QUIT\r\n");
  answer({ stage, ok: true, code: taken.code });
};

run().catch((error) => failed(error instanceof Refused ? error.code3 : undefined));
`;

/**
 * The program for `node -`'s standard input. `to` goes in it, not on a command line, where every
 * user of the server could read it.
 */
export function mailTestScript(input: MailTestScriptInput): string {
  const { to, tls, login, limitMs = MAIL_TEST_LIMIT_MS } = input;
  return `"use strict";
const TO = ${JSON.stringify(to)};
const TLS = ${JSON.stringify(tls)};
const LOGIN = ${JSON.stringify(login)};
const LIMIT_MS = ${limitMs};
const ADDRESS = ${String(MAIL_ADDRESS)};
${PROGRAM}`;
}
