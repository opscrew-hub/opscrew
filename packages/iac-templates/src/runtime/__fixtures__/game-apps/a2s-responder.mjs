/**
 * Synthetic A2S_INFO responder for T9216 Docker container tests.
 * Runs in `IMAGES.nodeAlpine` with Node built-ins only. Answers Valve A2S_INFO queries on
 * `QUERY_PORT` with this app's map, folder, game, maxPlayers, release version, and EDF 0x80
 * advertised game port (`GAME_PORT`). Never logs or sends any secret.
 */
import dgram from "node:dgram";
import fs from "node:fs";
import path from "node:path";

const HEADER = Buffer.from([0xff, 0xff, 0xff, 0xff]);
const A2S_INFO_REQUEST_TYPE = 0x54;
const A2S_INFO_RESPONSE_TYPE = 0x49;
const A2S_PAYLOAD = "Source Engine Query\0";

function requirePort(name) {
  const raw = process.env[name];
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${name}: ${String(raw)}`);
  }
  return port;
}

const queryPort = requirePort("QUERY_PORT");
const gamePort = requirePort("GAME_PORT");
const map = process.env.GAME_MAP || "Everon";
const folder = process.env.GAME_FOLDER || "synthetic";
const game = process.env.GAME_NAME || "Synthetic Game";
const maxPlayers = Number(process.env.GAME_MAX_PLAYERS || "32");
const version = process.env.RELEASE_VERSION || "1.0.0";
const serverName = process.env.GAME_SERVER_LABEL || `Synthetic ${folder}`;
const worldFile = process.env.GAME_WORLD_FILE || "/data/world.bin";

function cstr(value) {
  return Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0x00])]);
}

function buildInfoResponse() {
  const fixed = Buffer.alloc(9);
  fixed.writeUInt16LE(1000, 0); // synthetic non-The-Ship Steam AppID
  fixed.writeUInt8(0, 2); // players
  fixed.writeUInt8(maxPlayers & 0xff, 3); // maxPlayers
  fixed.writeUInt8(0, 4); // bots
  fixed.writeUInt8(0x64, 5); // server type: 'd' (dedicated)
  fixed.writeUInt8(0x6c, 6); // environment: 'l' (Linux)
  fixed.writeUInt8(0, 7); // visibility: public
  fixed.writeUInt8(1, 8); // VAC: secured

  // EDF 0x80 announces the 2-byte little-endian game port immediately following.
  const edf = Buffer.alloc(3);
  edf.writeUInt8(0x80, 0);
  edf.writeUInt16LE(gamePort, 1);

  return Buffer.concat([
    HEADER,
    Buffer.from([A2S_INFO_RESPONSE_TYPE, 0x11]), // 'I', protocol 17
    cstr(serverName),
    cstr(map),
    cstr(folder),
    cstr(game),
    fixed,
    cstr(version),
    edf,
  ]);
}

// Verify the mounted data folder exists without mutating any pre-seeded world file.
const worldDir = path.dirname(worldFile);
if (!fs.existsSync(worldDir)) {
  fs.mkdirSync(worldDir, { recursive: true });
}
if (!fs.existsSync(worldFile)) {
  fs.writeFileSync(worldFile, `synthetic-world:${folder}\n`, "utf8");
}

const infoPacket = buildInfoResponse();
const sockets = [];

const querySocket = dgram.createSocket("udp4");
querySocket.on("message", (msg, rinfo) => {
  if (
    msg.length >= 5 + A2S_PAYLOAD.length &&
    msg[0] === 0xff &&
    msg[1] === 0xff &&
    msg[2] === 0xff &&
    msg[3] === 0xff &&
    msg[4] === A2S_INFO_REQUEST_TYPE &&
    msg.subarray(5, 5 + A2S_PAYLOAD.length).toString("ascii") === A2S_PAYLOAD
  ) {
    querySocket.send(infoPacket, rinfo.port, rinfo.address);
  }
});
querySocket.bind(queryPort, "0.0.0.0", () => {
  process.stdout.write(`a2s-ready query=${queryPort} game=${gamePort} version=${version}\n`);
});
sockets.push(querySocket);

if (gamePort !== queryPort) {
  const gameSocket = dgram.createSocket("udp4");
  gameSocket.on("message", (msg, rinfo) => {
    // Also respond if a probe checks A2S on the game port, and keep the port bound.
    if (
      msg.length >= 5 + A2S_PAYLOAD.length &&
      msg[0] === 0xff &&
      msg[1] === 0xff &&
      msg[2] === 0xff &&
      msg[3] === 0xff &&
      msg[4] === A2S_INFO_REQUEST_TYPE
    ) {
      gameSocket.send(infoPacket, rinfo.port, rinfo.address);
    }
  });
  gameSocket.bind(gamePort, "0.0.0.0");
  sockets.push(gameSocket);
}

function shutdown() {
  let pending = sockets.length;
  if (pending === 0) process.exit(0);
  for (const sock of sockets) {
    try {
      sock.close(() => {
        pending -= 1;
        if (pending <= 0) process.exit(0);
      });
    } catch {
      pending -= 1;
      if (pending <= 0) process.exit(0);
    }
  }
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
