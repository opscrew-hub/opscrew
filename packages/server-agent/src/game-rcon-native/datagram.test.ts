import { createHash } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
import {
  DATAGRAM_LIMITS,
  type DatagramOptions,
  type DatagramProtocol,
  runDatagramCommand,
} from "./datagram";
import { hmacMd4 } from "./md4";

/** One console command to a GoldSrc or Quake family game over UDP (#601), against a fake game. */

const PASSWORD = "a1B2".repeat(8);
const LOOPBACK = [127, 0, 0, 1].join(".");
const HEAD = Buffer.from([255, 255, 255, 255]);
const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const sockets: Socket[] = [];
afterEach(() => {
  for (const socket of sockets.splice(0)) socket.close();
});

type Reply = (body: string | Buffer, head?: Buffer) => void;

/** A game that hands each packet, without its four 0xFF bytes, to `hear`. */
async function game(protocol: DatagramProtocol, hear: (packet: Buffer, reply: Reply) => void) {
  const heard: Buffer[] = [];
  const socket = createSocket("udp4");
  sockets.push(socket);
  socket.on("message", (message: Buffer, from: RemoteInfo) => {
    expect(message.subarray(0, 4)).toEqual(HEAD);
    const packet = message.subarray(4);
    heard.push(packet);
    hear(packet, (body, head = HEAD) =>
      socket.send(Buffer.concat([head, Buffer.from(body)]), from.port, from.address),
    );
  });
  await new Promise<void>((resolve) => socket.bind(0, LOOPBACK, resolve));
  const run = (command: string, o: Partial<Pick<DatagramOptions, "mask">> = {}) =>
    runDatagramCommand(
      protocol,
      {
        ...o,
        createSocket,
        host: LOOPBACK,
        port: socket.address().port,
        now: () => NOW,
        limits: { ...DATAGRAM_LIMITS, loginMs: 400, askMs: 150, answerMs: 400, quietMs: 200 },
      },
      command,
      PASSWORD,
    );
  return { run, heard, texts: () => heard.map((one) => one.toString("latin1")) };
}

describe("goldsrc", () => {
  const hlds = (answer: (reply: Reply) => void) =>
    game("goldsrc", (packet, reply) => {
      if (packet.toString() === "challenge rcon\n") reply("challenge rcon 1234567890\n");
      else answer(reply);
    });

  it("asks for a challenge, sends the command once and joins its answer's packets", async () => {
    const { run, texts } = await hlds((reply) => {
      reply("lhostname: test\n\0\0");
      reply("lmap: de_dust2\n\0\0");
    });
    expect(await run("status")).toEqual({
      receipt: "answered",
      answer: "hostname: test\nmap: de_dust2\n",
    });
    expect(texts()).toEqual(["challenge rcon\n", `rcon 1234567890 "${PASSWORD}" status`]);
  });

  /** A piece of a packet over 1400 bytes: `index` of `total`, all with one number. */
  const piece = (number: number, index: number, total: number) => {
    const head = Buffer.alloc(9);
    head.writeInt32LE(-2);
    head.writeInt32LE(number, 4);
    head[8] = (index << 4) | total;
    return head;
  };

  it("joins a packet the game split, whatever order its pieces come in", async () => {
    const whole = Buffer.concat([HEAD, Buffer.from(`l${"a".repeat(1400)}${"b".repeat(700)}\0\0`)]);
    const { run } = await hlds((reply) => {
      reply(whole.subarray(1400), piece(7, 1, 2));
      reply(whole.subarray(0, 1400), piece(7, 0, 2));
      reply("lend\n\0\0");
    });
    expect(await run("cvarlist")).toEqual({
      receipt: "answered",
      answer: `${"a".repeat(1400)}${"b".repeat(700)}end\n`,
    });
  });

  it("says that an answer isn't whole when a piece of it is lost", async () => {
    const start = Buffer.concat([HEAD, Buffer.from("lfirst piece ")]);
    const first = await hlds((reply) => reply(start, piece(7, 0, 2)));
    expect(await first.run("cvarlist")).toEqual({
      receipt: "answered",
      answer: "first piece ",
      truncated: true,
    });
    const last = await hlds((reply) => {
      reply("second piece", piece(7, 1, 2));
      reply("lend\n\0\0");
    });
    expect(await last.run("cvarlist")).toEqual({
      receipt: "answered",
      answer: "end\n",
      truncated: true,
    });
    const alone = await hlds((reply) => reply("second piece", piece(7, 1, 2)));
    expect(await alone.run("cvarlist")).toEqual({ receipt: "acknowledged", truncated: true });
  });

  it("takes a last packet with nothing in it as the game's word that it ran", async () => {
    const { run } = await hlds((reply) => reply("l\0\0"));
    expect(await run("mp_friendlyfire 1")).toEqual({ receipt: "acknowledged" });
  });

  it("sends a refused password once and never again", async () => {
    for (const why of ["", "No password set for this server.\n", "No privilege.\n"]) {
      const { run, heard } = await hlds((reply) => reply(`lBad rcon_password.\n${why}\0\0`));
      expect(await run("status")).toEqual({ receipt: "none", code: "login-refused" });
      expect(heard).toHaveLength(2);
    }
  });

  it("doesn't call a lost challenge a wrong password", async () => {
    const { run } = await hlds((reply) => reply("lBad rcon_password.\nBad challenge.\n\0\0"));
    expect(await run("status")).toEqual({ receipt: "none", code: "malformed" });
  });

  it("sends no password to a game that gives no challenge, such as one that banned the server", async () => {
    const { run, texts } = await game("goldsrc", () => {});
    expect(await run("status")).toEqual({ receipt: "none", code: "login-timeout" });
    // The question holds nothing secret, so it may be asked again.
    expect(new Set(texts())).toEqual(new Set(["challenge rcon\n"]));
    expect(texts().length).toBeGreaterThan(1);
  });

  it("says that a command without any answer may have run", async () => {
    const { run, heard } = await hlds(() => {});
    expect(await run("changelevel de_nuke")).toEqual({
      receipt: "unknown",
      code: "timeout-after-send",
    });
    expect(heard).toHaveLength(2);
  });
});

describe("quake", () => {
  it("sends one packet and joins the answer's packets, past ones that aren't answers", async () => {
    const { run, texts } = await game("quake", (_, reply) => {
      reply("statusResponse\n\\sv_hostname\\x\n");
      reply("print\nmap: q3dm17\n");
      reply("print\nnum score\n");
    });
    expect(await run('say "hi there"')).toEqual({
      receipt: "answered",
      answer: "map: q3dm17\nnum score\n",
    });
    expect(texts()).toEqual([`rcon ${PASSWORD} say "hi there"`]);
  });

  it("knows each game's words for a wrong or missing password", async () => {
    for (const words of [
      "Bad rconpassword.\n",
      "Bad rconpassword\n",
      "Bad rcon_password.\n",
      "Invalid password.\n",
      "No rconpassword set on the server.\n",
      "No rconpassword set.\n",
      "The server must set 'rcon_password' for clients to use 'rcon'.\n",
    ]) {
      const { run, heard } = await game("quake", (_, reply) => reply(`print\n${words}`));
      expect(await run("status"), words).toEqual({ receipt: "none", code: "login-refused" });
      expect(heard).toHaveLength(1);
    }
  });

  it("counts a command the game dropped at its limit as unconfirmed, sent once", async () => {
    const { run, heard } = await game("quake", () => {});
    expect(await run("status")).toEqual({ receipt: "unknown", code: "timeout-after-send" });
    expect(heard).toHaveLength(1);
  });

  it("masks the answer before it cuts it", async () => {
    const { run } = await game("quake", (_, reply) => {
      reply(`print\nrconpassword is ${PASSWORD}`);
      for (let i = 0; i < 20; i++) reply(`print\n${"x".repeat(1000)}`);
    });
    const result = await run("rconpassword", {
      mask: (text) => text.replaceAll(PASSWORD, "[REDACTED]"),
    });
    expect(result.answer?.startsWith("rconpassword is [REDACTED]x")).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.answer).toHaveLength(DATAGRAM_LIMITS.maxAnswerBytes);
  });

  it("says when nothing is there to hear it", async () => {
    const result = await runDatagramCommand(
      "quake",
      {
        createSocket: () => {
          throw new Error("no socket");
        },
        host: LOOPBACK,
        port: 1,
        now: () => NOW,
      },
      "status",
      PASSWORD,
    );
    expect(result).toEqual({ receipt: "none", code: "unreachable" });
  });
});

describe("fivem", () => {
  it("sends Quake's packet and reads FXServer's answer, which has a space after its first word", async () => {
    const { run, texts } = await game("fivem", (_, reply) => {
      reply("print\nnot FXServer's\n");
      reply("print hostname: test\nclients: 0\n");
    });
    expect(await run("status")).toEqual({
      receipt: "answered",
      answer: "hostname: test\nclients: 0\n",
    });
    expect(texts()).toEqual([`rcon ${PASSWORD} status`]);
  });

  it("knows its words for a wrong and a missing password", async () => {
    for (const words of [
      "Invalid password.\n",
      "The server must set rcon_password to be able to use this command.\n",
    ]) {
      const { run, heard } = await game("fivem", (_, reply) => reply(`print ${words}`));
      expect(await run("status"), words).toEqual({ receipt: "none", code: "login-refused" });
      expect(heard).toHaveLength(1);
    }
  });

  it("counts a command dropped at the limit as unconfirmed, sent once", async () => {
    const { run, heard } = await game("fivem", () => {});
    expect(await run("status")).toEqual({ receipt: "unknown", code: "timeout-after-send" });
    expect(heard).toHaveLength(1);
  });
});

describe("quakeworld", () => {
  /** MVDSV's check of `rcon <hash><time> <command>`: SHA-1 over the words with the password. */
  const checks = (packet: string, words: readonly string[]) => {
    const [, key = ""] = packet.split(" ");
    const time = key.slice(40);
    const sum = createHash("sha1").update(`rcon ${PASSWORD}${time} `);
    for (const word of words) sum.update(`${word} `);
    return key.slice(0, 40) === sum.digest("hex").toUpperCase() ? time : undefined;
  };

  it("sends a hash with the time in place of the password", async () => {
    const { run, texts } = await game("quakeworld", (_, reply) => reply("n\xe8i\n\0"));
    expect(await run('say  "two  words" // no more')).toMatchObject({ receipt: "answered" });
    const [sent = ""] = texts();
    expect(sent).not.toContain(PASSWORD);
    expect(sent.endsWith(' say  "two  words" // no more')).toBe(true);
    const time = checks(sent, ["say", "two  words"]);
    expect(time).toMatch(/^[0-9A-F]{16}$/);
    expect(Buffer.from(time ?? "", "hex").readBigUInt64LE()).toBe(BigInt(NOW / 1000));
  });

  it("reads the game's coloured letters as plain ones and replaces high-bit control bytes (0x80-0x9f) with U+FFFD", async () => {
    const { run } = await game("quakeworld", (_, reply) =>
      reply(Buffer.from([0x6e, 0xf3, 0xf4, 0x8a, 0x8d, 0x12, 0x0a, 0])),
    );
    expect(await run("status")).toEqual({
      receipt: "answered",
      answer: "st\uFFFD\uFFFD\x12\n",
    });
  });

  it("can't tell a wrong password from the game's limit, and says so", async () => {
    const { run, heard } = await game("quakeworld", (_, reply) => reply("nBad rcon_password.\n\0"));
    expect(await run("status")).toEqual({ receipt: "unknown", code: "refused-or-limited" });
    expect(heard).toHaveLength(1);
  });
});

describe("darkplaces", () => {
  it("answers the game's challenge with a hash, never with the password", async () => {
    const { run, heard } = await game("darkplaces", (packet, reply) => {
      if (packet.toString() === "getchallenge") {
        // The game adds its key exchange after the challenge.
        reply("challenge AbCdEfGhIjK\0vlen\x01");
        return;
      }
      const intro = "srcon HMAC-MD4 CHALLENGE ";
      expect(packet.toString("latin1").startsWith(intro)).toBe(true);
      const hash = packet.subarray(intro.length, intro.length + 16);
      expect(packet[intro.length + 16]).toBe(0x20);
      const rest = packet.subarray(intro.length + 17);
      expect(rest.toString()).toBe("AbCdEfGhIjK status 1");
      reply(
        hash.equals(hmacMd4(PASSWORD, rest))
          ? "nmap: warfare\n"
          : "n^1server denied rcon access to x\n",
      );
    });
    expect(await run("status 1")).toEqual({ receipt: "answered", answer: "map: warfare\n" });
    expect(heard.some((one) => one.includes(PASSWORD))).toBe(false);
    expect(heard).toHaveLength(2);
  });

  it("can't tell a wrong password from a challenge a flood pushed out, and says so", async () => {
    const { run } = await game("darkplaces", (packet, reply) =>
      reply(
        packet.toString() === "getchallenge"
          ? "challenge AbCdEfGhIjK\0"
          : "n^1server denied rcon access to 127.0.0.1:5000\n",
      ),
    );
    expect(await run("status")).toEqual({ receipt: "unknown", code: "refused-or-limited" });
  });
});
