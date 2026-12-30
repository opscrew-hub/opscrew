/**
 * A fake SMTP server for the mail test's script, and the certificates it answers with: each made
 * for the run, signed by a certificate authority of the test's own. Tests only.
 */
import { createPrivateKey } from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { generateP256, localCaCertificate, signedLeafCertificate } from "@opscrew/core";

/** A certificate authority and a server certificate for `hostname`, as PEM. */
export function testCertificates(hostname: string): { ca: string; cert: string; key: string } {
  const now = new Date(Date.now() - 60_000);
  const caKey = createPrivateKey(generateP256().privateKey);
  const ca = localCaCertificate(caKey, { commonName: "OpsCrew test CA", days: 2, now });
  const key = generateP256().privateKey;
  const cert = signedLeafCertificate({
    caKey,
    caCertificate: ca,
    key: createPrivateKey(key),
    hostnames: [hostname],
    days: 1,
    now,
  });
  return { ca, cert, key };
}

export interface FakeSmtpOptions {
  tls: "implicit" | "starttls";
  cert: string;
  key: string;
  /** The answer to a command, by its first word (`AUTH`, `DATA`), or to `greeting` and `message`. */
  answers?: Record<string, string>;
  /** The lines EHLO lists; default: STARTTLS (before TLS) and AUTH PLAIN LOGIN. */
  offers?: string[];
  /** Ends the connection at this command, or at `message` once it has the whole text. */
  hangsUpAt?: string;
  /** Answers nothing at all. */
  silent?: boolean;
}

export interface FakeSmtp {
  port: number;
  /** Every line it was sent, with whether it came over TLS. */
  lines: { text: string; encrypted: boolean }[];
  close(): Promise<void>;
}

/** Starts the server on a free port of 127.0.0.1. */
export async function fakeSmtp(options: FakeSmtpOptions): Promise<FakeSmtp> {
  const { cert, key, answers = {} } = options;
  const lines: FakeSmtp["lines"] = [];
  const sockets = new Set<net.Socket>();
  const context = tls.createSecureContext({ cert, key });

  const serve = (socket: net.Socket, encrypted: boolean) => {
    let text = "";
    let message = false;
    let login = 0;
    const say = (line: string) => socket.write(`${line}\r\n`);
    const onData = (chunk: Buffer) => {
      text += chunk.toString("utf8");
      for (;;) {
        const end = text.indexOf("\r\n");
        if (end < 0) return;
        const line = text.slice(0, end);
        text = text.slice(end + 2);
        lines.push({ text: line, encrypted });
        if (message) {
          if (line !== ".") continue;
          message = false;
          if (options.hangsUpAt === "message") {
            socket.destroy();
            return;
          }
          say(answers.message ?? "250 2.0.0 queued as 12345");
          continue;
        }
        if (login > 0) {
          login -= 1;
          say(login > 0 ? "334 UGFzc3dvcmQ6" : (answers.LOGIN ?? "235 ok"));
          continue;
        }
        const word = (line.split(" ")[0] ?? "").toUpperCase();
        if (word === options.hangsUpAt) {
          socket.destroy();
          return;
        }
        if (word === "EHLO") {
          const offers = options.offers ?? [
            ...(encrypted ? [] : ["STARTTLS"]),
            "AUTH PLAIN LOGIN",
          ];
          say(
            (encrypted ? answers["EHLO over TLS"] : undefined) ??
              ["250-mail.test", ...offers.map((o) => `250-${o}`), "250 HELP"].join("\r\n"),
          );
        } else if (word === "STARTTLS") {
          say(answers.STARTTLS ?? "220 go ahead");
          if (answers.STARTTLS !== undefined) continue;
          socket.off("data", onData);
          const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: context });
          secure.on("error", () => {});
          serve(secure, true);
          return;
        } else if (word === "AUTH" && line === "AUTH LOGIN") {
          login = 2;
          say("334 VXNlcm5hbWU6");
        } else if (word === "AUTH") say(answers.AUTH ?? "235 2.7.0 welcome");
        else if (word === "DATA") {
          say(answers.DATA ?? "354 go on");
          message = answers.DATA === undefined;
        } else if (word === "QUIT") socket.end("221 bye\r\n");
        else say(answers[word] ?? "250 ok");
      }
    };
    socket.on("data", onData);
  };

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    if (options.silent === true) return;
    const greeting = `${answers.greeting ?? "220 mail.test ESMTP"}\r\n`;
    if (options.tls === "starttls") {
      socket.write(greeting);
      serve(socket, false);
      return;
    }
    const secure = new tls.TLSSocket(socket, { isServer: true, secureContext: context });
    secure.on("error", () => {});
    secure.once("secure", () => secure.write(greeting));
    serve(secure, true);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    lines,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
