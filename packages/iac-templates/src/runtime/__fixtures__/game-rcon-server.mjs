// The game-rcon container test's synthetic RCON server (feature 091, T9116). It answers with the
// shapes the unit tests' fixtures use (packages/server-agent/src/game-rcon/__fixtures__), written
// again here because it runs alone in a container:
//
//   node game-rcon-server.mjs <settings.json>   { protocol, address, port, password }
//
// `bercon` is Arma Reforger's documented RCON over UDP, `source` is Source RCON over TCP. It prints
// one JSON line per packet it gets, in order: its packet log. A login's line says only whether the
// password was right, never the password.
import { createSocket } from "node:dgram";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";

const { protocol, address, port, password } = JSON.parse(readFileSync(process.argv[2], "utf8"));
const log = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);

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
  socket.bind(port, address, () => log({ kind: "ready" }));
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
          socket.write(sourcePacket(id, 0, "hostname: fixture"));
        } else log({ kind: "before-login" });
      }
    });
  });
  server.listen(port, address, () => log({ kind: "ready" }));
}

if (protocol === "bercon") bercon();
else if (protocol === "source") source();
else throw new Error(`Unknown protocol ${JSON.stringify(protocol)}: use bercon or source.`);
