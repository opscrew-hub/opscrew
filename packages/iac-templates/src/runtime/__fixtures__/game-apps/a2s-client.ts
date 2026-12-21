import dgram from "node:dgram";

const HEADER = Buffer.from([0xff, 0xff, 0xff, 0xff]);
const REQUEST = Buffer.concat([
  HEADER,
  Buffer.from([0x54]),
  Buffer.from("Source Engine Query\0", "ascii"),
]);

export interface ParsedA2sInfo {
  readonly protocol: number;
  readonly name: string;
  readonly map: string;
  readonly folder: string;
  readonly game: string;
  readonly appId: number;
  readonly players: number;
  readonly maxPlayers: number;
  readonly bots: number;
  readonly version: string;
  readonly edf: number | undefined;
  /** The game port advertised via EDF 0x80, when present. */
  readonly advertisedPort: number | undefined;
}

function readCString(buf: Buffer, offset: number): [value: string, nextOffset: number] {
  const end = buf.indexOf(0x00, offset);
  if (end < 0) throw new Error(`Unterminated A2S string at offset ${offset}`);
  return [buf.subarray(offset, end).toString("utf8"), end + 1];
}

/** Builds a synthetic A2S_INFO reply buffer (matching `a2s-responder.mjs`) for offline checks. */
export function buildA2sInfoPacket(input: {
  name: string;
  map: string;
  folder: string;
  game: string;
  maxPlayers: number;
  version: string;
  advertisedPort: number;
}): Buffer {
  const cstr = (v: string) => Buffer.concat([Buffer.from(v, "utf8"), Buffer.from([0x00])]);
  const fixed = Buffer.alloc(9);
  fixed.writeUInt16LE(1000, 0);
  fixed.writeUInt8(0, 2);
  fixed.writeUInt8(input.maxPlayers & 0xff, 3);
  fixed.writeUInt8(0, 4);
  fixed.writeUInt8(0x64, 5);
  fixed.writeUInt8(0x6c, 6);
  fixed.writeUInt8(0, 7);
  fixed.writeUInt8(1, 8);
  const edf = Buffer.alloc(3);
  edf.writeUInt8(0x80, 0);
  edf.writeUInt16LE(input.advertisedPort, 1);
  return Buffer.concat([
    HEADER,
    Buffer.from([0x49, 0x11]),
    cstr(input.name),
    cstr(input.map),
    cstr(input.folder),
    cstr(input.game),
    fixed,
    cstr(input.version),
    edf,
  ]);
}

/** Parses a single-packet Valve A2S_INFO response including EDF 0x80 advertised game port. */
export function parseA2sInfoPacket(buf: Buffer): ParsedA2sInfo {
  if (buf.length < 7) throw new Error(`A2S reply too short (${buf.length} bytes)`);
  if (buf[0] !== 0xff || buf[1] !== 0xff || buf[2] !== 0xff || buf[3] !== 0xff) {
    throw new Error("A2S reply missing 0xFFFFFFFF header");
  }
  if (buf[4] !== 0x49) {
    throw new Error(`Unexpected A2S packet type: 0x${(buf[4] ?? 0).toString(16)}`);
  }
  const protocol = buf[5] as number;
  let offset = 6;
  let name: string;
  let map: string;
  let folder: string;
  let game: string;
  [name, offset] = readCString(buf, offset);
  [map, offset] = readCString(buf, offset);
  [folder, offset] = readCString(buf, offset);
  [game, offset] = readCString(buf, offset);
  if (offset + 9 > buf.length) throw new Error("A2S reply truncated before fixed fields");
  const appId = buf.readUInt16LE(offset);
  const players = buf.readUInt8(offset + 2);
  const maxPlayers = buf.readUInt8(offset + 3);
  const bots = buf.readUInt8(offset + 4);
  offset += 9;
  let version: string;
  [version, offset] = readCString(buf, offset);
  let edf: number | undefined;
  let advertisedPort: number | undefined;
  if (offset < buf.length) {
    edf = buf.readUInt8(offset);
    offset += 1;
    if ((edf & 0x80) !== 0) {
      if (offset + 2 > buf.length) throw new Error("A2S reply truncated in EDF 0x80 game port");
      advertisedPort = buf.readUInt16LE(offset);
    }
  }
  return {
    protocol,
    name,
    map,
    folder,
    game,
    appId,
    players,
    maxPlayers,
    bots,
    version,
    edf,
    advertisedPort,
  };
}

/** Sends one A2S_INFO UDP query to `host:port` and waits up to `timeoutMs` for a reply. */
export function queryA2sOnce(
  host: string,
  port: number,
  timeoutMs = 1500,
): Promise<{ raw: Buffer; info: ParsedA2sInfo }> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      fn();
    };
    const timer = setTimeout(() => {
      done(() => reject(new Error(`A2S query to ${host}:${port} timed out after ${timeoutMs} ms`)));
    }, timeoutMs);
    socket.on("error", (err) => done(() => reject(err)));
    socket.on("message", (msg) => {
      done(() => {
        try {
          resolve({ raw: Buffer.from(msg), info: parseA2sInfoPacket(msg) });
        } catch (err) {
          reject(err);
        }
      });
    });
    socket.send(REQUEST, port, host, (err) => {
      if (err) done(() => reject(err));
    });
  });
}

/** Retries `queryA2sOnce` until the responder answers or `deadlineMs` elapses. */
export async function waitForA2s(
  host: string,
  port: number,
  options: { deadlineMs?: number; expectedVersion?: string } = {},
): Promise<{ raw: Buffer; info: ParsedA2sInfo }> {
  const deadline = Date.now() + (options.deadlineMs ?? 30_000);
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await queryA2sOnce(host, port, 1000);
      if (options.expectedVersion === undefined || res.info.version === options.expectedVersion) {
        return res;
      }
      lastError = new Error(
        `Expected A2S version ${options.expectedVersion}, got ${res.info.version}`,
      );
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `Timed out waiting for A2S on ${host}:${port}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

/** Allocates `count` distinct currently-free UDP ports on `127.0.0.1`. */
export async function allocateFreeUdpPorts(count: number): Promise<number[]> {
  const sockets: dgram.Socket[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const sock = dgram.createSocket("udp4");
      sockets.push(sock);
      const port = await new Promise<number>((resolve, reject) => {
        sock.once("error", reject);
        sock.bind(0, "127.0.0.1", () => {
          const addr = sock.address();
          resolve(addr.port);
        });
      });
      ports.push(port);
    }
    return ports;
  } finally {
    await Promise.all(
      sockets.map(
        (s) =>
          new Promise<void>((resolve) => {
            try {
              s.close(() => resolve());
            } catch {
              resolve();
            }
          }),
      ),
    );
  }
}
