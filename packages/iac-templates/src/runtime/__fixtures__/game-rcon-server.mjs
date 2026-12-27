// The game-rcon container test's synthetic RCON server (feature 091, T9116). It answers with the
// shapes the unit tests' fixtures use (packages/server-agent/src/game-rcon/__fixtures__), written
// again here because it runs alone in a container:
//
//   node game-rcon-server.mjs <settings.json>   { protocol, address, port, password, zeroId }
//
// `bercon` is Arma Reforger's documented RCON over UDP, `source` is Source RCON over TCP, `webrcon`
// Rust's JSON over a WebSocket and `telnet` the console of 7 Days to Die, and `fivem` FiveM's over UDP (#666). It prints
// one JSON line per packet it gets, in order: its packet log. With `zeroId`, `source` answers a
// command with id 0, as Palworld does. A login's line says only whether the
// password was right, never the password.
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";

const { protocol, address, port, password, zeroId } = JSON.parse(
  readFileSync(process.argv[2], "utf8"),
);
const log = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);
/** The first line, with the port that port 0 became. */
const ready = (server) => log({ kind: "ready", port: server.address().port });

/** Three players: kicking 17 is acknowledged, kicking 42 gets no answer at all. */
const ROSTER = [
  "Players on server:",
  "1 ; 11111111-1111-4111-8111-111111111111 ; Player Alpha",
  "17 ; 22222222-2222-4222-8222-222222222222 ; Player Bravo",
  "42 ; 33333333-3333-4333-8333-333333333333 ; Player Charlie",
].join("\n");

function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function datagram(...payload) {
  const body = Buffer.concat(
    payload.map((part) => (typeof part === "number" ? Buffer.of(part) : Buffer.from(part, "utf8"))),
  );
  const bytes = Buffer.concat([Buffer.from("BE\0\0\0\0\xff", "latin1"), body]);
  bytes.writeUInt32LE(crc32(bytes.subarray(6)), 2);
  return bytes;
}

function bercon() {
  const socket = createSocket("udp4");
  const clients = new Set();
  socket.on("message", (bytes, from) => {
    const valid =
      bytes.length >= 8 &&
      bytes.toString("latin1", 0, 2) === "BE" &&
      bytes[6] === 0xff &&
      bytes.readUInt32LE(2) === crc32(bytes.subarray(6));
    if (!valid) return log({ kind: "invalid" });
    const client = `${from.address}:${from.port}`;
    const send = (...payload) => socket.send(datagram(...payload), from.port, from.address);
    const [type, seq] = [bytes[7], bytes[8]];
    if (type === 0x00) {
      const ok = bytes.toString("utf8", 8) === password;
      log({ kind: "login", ok });
      if (ok) clients.add(client);
      return send(0x00, ok ? 0x01 : 0x00);
    }
    if (type === 0x02) return log({ kind: "message-ack", seq });
    const body = bytes.toString("utf8", 9);
    if (!clients.has(client)) return log({ kind: "before-login" });
    if (body === "@logout") {
      clients.delete(client);
      return log({ kind: "logout", seq });
    }
    log({ kind: "command", seq, body });
    if (body === "#kick 42") return;
    send(0x01, seq);
    // The roster comes as a server message, which the client must acknowledge.
    if (body === "#players") send(0x02, 0, ROSTER);
  });
  socket.bind(port, address, () => ready(socket));
}

function sourcePacket(id, type, body) {
  const text = Buffer.from(body, "utf8");
  const packet = Buffer.alloc(14 + text.length);
  packet.writeInt32LE(10 + text.length, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  text.copy(packet, 12);
  return packet;
}

function source() {
  const server = createServer((socket) => {
    let pending = Buffer.alloc(0);
    let loggedIn = false;
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readInt32LE(0)) {
        const size = pending.readInt32LE(0);
        const [id, type] = [pending.readInt32LE(4), pending.readInt32LE(8)];
        const body = pending.toString("utf8", 12, 2 + size);
        pending = pending.subarray(4 + size);
        if (type === 3) {
          loggedIn = body === password;
          log({ kind: "login", ok: loggedIn });
          socket.write(sourcePacket(id, 0, ""));
          socket.write(sourcePacket(loggedIn ? id : -1, 2, ""));
        } else if (loggedIn) {
          log({ kind: "command", seq: id, body });
          socket.write(sourcePacket(zeroId ? 0 : id, 0, "hostname: fixture"));
        } else log({ kind: "before-login" });
      }
    });
  });
  server.listen(port, address, () => ready(server));
}

/** A text frame a WebSocket server sends: never masked, and short here. */
function frame(text) {
  const body = Buffer.from(text, "utf8");
  if (body.length > 125) throw new Error("The fixture sends only short frames.");
  return Buffer.concat([Buffer.of(0x81, body.length), body]);
}

/** Rust takes the connection whatever its password, and then closes one with a wrong password. */
function webrcon() {
  const server = createHttpServer((_request, response) => response.writeHead(400).end());
  server.on("upgrade", (request, socket) => {
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.on("error", () => {});
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );
    const ok = request.url === `/${password}`;
    log({ kind: "login", ok });
    if (!ok) return socket.end(Buffer.of(0x88, 0));
    let pending = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (pending.length < 6) return;
        const long = (pending[1] & 127) === 126;
        const length = long ? pending.readUInt16BE(2) : pending[1] & 127;
        const at = long ? 4 : 2;
        if (pending.length < at + 4 + length) return;
        const mask = pending.subarray(at, at + 4);
        const body = pending.subarray(at + 4, at + 4 + length).map((byte, i) => byte ^ mask[i % 4]);
        const opcode = pending[0] & 15;
        pending = pending.subarray(at + 4 + length);
        if (opcode === 8) return socket.end(Buffer.of(0x88, 0));
        if (opcode !== 1) continue;
        const asked = JSON.parse(Buffer.from(body).toString("utf8"));
        log({ kind: "command", seq: asked.Identifier, body: asked.Message });
        // What players write comes to every connection, with no command's number.
        socket.write(frame(JSON.stringify({ Message: "a chat line", Identifier: 0 })));
        const answer = { Message: "hostname: fixture", Identifier: asked.Identifier };
        socket.write(frame(JSON.stringify(answer)));
      }
    });
  });
  server.listen(port, address, () => ready(server));
}

/** 7 Days to Die: lines of text, its log among them, which has each command before its answer. */
function telnet() {
  const server = createServer((socket) => {
    let pending = "";
    let loggedIn = false;
    socket.on("error", () => {});
    socket.write("Please enter password:\r\n");
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      const lines = pending.split("\r\n");
      pending = lines.pop();
      for (const line of lines) {
        if (loggedIn) {
          log({ kind: "command", body: line });
          const from = `${socket.remoteAddress}:${socket.remotePort}`;
          socket.write(
            `2026-12-27T10:00:00 12.345 INF Executing command '${line}' by Telnet from ${from}\r\nhostname: fixture\r\n`,
          );
          continue;
        }
        loggedIn = line === password;
        log({ kind: "login", ok: loggedIn });
        socket.write(
          loggedIn
            ? "Logon successful.\r\n\r\nPress 'help' to get a list of all commands. Press 'exit' to end session.\r\n\r\n"
            : "Password incorrect, please enter password:\r\n",
        );
      }
    });
  });
  server.listen(port, address, () => ready(server));
}

/** FiveM's FXServer: Quake 3's packet on UDP, and answers with a space after `print`. */
function fivem() {
  const socket = createSocket("udp4");
  socket.on("message", (bytes, from) => {
    const [, given, body] = /^\xff{4}rcon (\S+) (.*)$/s.exec(bytes.toString("latin1")) ?? [];
    if (given === undefined) return log({ kind: "invalid" });
    const ok = given === password;
    log({ kind: "login", ok });
    if (ok) log({ kind: "command", body });
    const answer = `print ${ok ? "hostname: fixture" : "Invalid password."}\n`;
    socket.send(Buffer.concat([Buffer.alloc(4, 255), Buffer.from(answer)]), from.port, from.address);
  });
  socket.bind(port, address, () => ready(socket));
}

const servers = { bercon, source, webrcon, telnet, fivem };
if (!Object.hasOwn(servers, protocol)) {
  throw new Error(
    `Unknown protocol ${JSON.stringify(protocol)}: use ${Object.keys(servers).join(", ")}.`,
  );
}
servers[protocol]();
