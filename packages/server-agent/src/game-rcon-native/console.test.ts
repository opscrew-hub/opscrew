import { connect, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { CONAN_LIST_TWO } from "../game-rcon/__fixtures__/conan/answers";
import {
  PALWORLD_LIST_AFTER_KICK_BOB,
  PALWORLD_LIST_TWO,
  PALWORLD_STEAM_BOB,
} from "../game-rcon/__fixtures__/palworld/answers";
import { createCommandSessionAdapter } from "../game-rcon/adapter";
import { createConanDialect } from "../game-rcon/dialects/conan";
import { createPalworldDialect } from "../game-rcon/dialects/palworld";
import { runSourceCommand, SOURCE_CONSOLE_LIMITS, type SourceConsoleOptions } from "./console";

/** One console command over Source RCON against a fake game (#600). */

const PASSWORD = "a1".repeat(16);
const LOOPBACK = [127, 0, 0, 1].join(".");
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

function packet(id: number, type: number, body: string | Buffer, ends = 2): Buffer {
  const content = Buffer.from(body);
  const out = Buffer.alloc(12 + content.length + ends);
  out.writeInt32LE(8 + content.length + ends, 0);
  out.writeInt32LE(id, 4);
  out.writeInt32LE(type, 8);
  content.copy(out, 12);
  return out;
}

/** A game that takes the login and gives `answer` the command's id and socket. */
async function game(
  answer: (socket: Socket, id: number, command: string) => void,
  login: (socket: Socket, id: number, password: string) => void = (socket, id, password) => {
    socket.write(packet(id, 0, ""));
    socket.write(packet(password === PASSWORD ? id : -1, 2, ""));
  },
) {
  const commands: string[] = [];
  const server = createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= 4 + buffer.readInt32LE(0)) {
        const size = buffer.readInt32LE(0);
        const [id, type] = [buffer.readInt32LE(4), buffer.readInt32LE(8)];
        const body = buffer.toString("utf8", 12, 4 + size - 2);
        buffer = buffer.subarray(4 + size);
        if (type === 3) login(socket, id, body);
        else {
          commands.push(body);
          answer(socket, id, body);
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const run = (
    command: string,
    password = PASSWORD,
    o: Partial<Pick<SourceConsoleOptions, "zeroId" | "mask" | "limits">> = {},
  ) =>
    runSourceCommand(
      {
        limits: { ...SOURCE_CONSOLE_LIMITS, loginMs: 300, answerMs: 400, quietMs: 200 },
        ...o,
        connectTcp: connect,
        host: LOOPBACK,
        port,
      },
      command,
      password,
    );
  return { run, commands };
}

describe("runSourceCommand", () => {
  it("answers with every packet of the command, in one text", async () => {
    const accent = Buffer.from("é");
    const { run, commands } = await game((socket, id) => {
      socket.write(packet(id, 0, Buffer.concat([Buffer.from("one "), accent.subarray(0, 1)])));
      setTimeout(() => socket.write(packet(id, 0, accent.subarray(1))), 20);
    });
    expect(await run("status")).toEqual({ receipt: "answered", answer: "one é" });
    expect(commands).toEqual(["status"]);
  });

  it("skips packets the game sends unasked, before and after the command", async () => {
    const { run } = await game(
      (socket, id) => {
        socket.write(packet(0, 0, "Keep Alive"));
        socket.write(packet(id, 0, "players: 0"));
        socket.write(packet(0, 0, "chat"));
      },
      (socket, id) => {
        socket.write(packet(0, 0, "Keep Alive"));
        socket.write(packet(id, 2, ""));
      },
    );
    expect(await run("ListPlayers")).toEqual({ receipt: "answered", answer: "players: 0" });
  });

  it("takes an empty answer, and ARK's words for one, as acknowledged", async () => {
    for (const body of ["", "Server received, But no response!! \n "]) {
      const { run } = await game((socket, id) => socket.write(packet(id, 0, body)));
      expect(await run("SaveWorld")).toEqual({ receipt: "acknowledged" });
    }
  });

  it("says unknown when no answer comes, or the game closes after the command", async () => {
    const silent = await game(() => {});
    expect(await silent.run("nonsense")).toEqual({
      receipt: "unknown",
      code: "timeout-after-send",
    });
    const closing = await game((socket) => socket.end());
    expect(await closing.run("quit")).toEqual({ receipt: "unknown", code: "closed-after-send" });
    // Never a second time.
    expect(silent.commands).toHaveLength(1);
    expect(closing.commands).toHaveLength(1);
  });

  it("keeps an answer the game closes after", async () => {
    const { run } = await game((socket, id) => socket.end(packet(id, 0, "bye")));
    expect(await run("quit")).toEqual({ receipt: "answered", answer: "bye" });
  });

  it("cuts a long answer and says so", async () => {
    const { run } = await game((socket, id) => {
      for (let part = 0; part < 6; part++) socket.write(packet(id, 0, "é".repeat(2000)));
    });
    const result = await run("cvarlist");
    expect(result).toMatchObject({ receipt: "answered", truncated: true });
    expect(Buffer.byteLength(result.answer ?? "")).toBeLessThanOrEqual(16_384);
    expect(result.answer).toMatch(/^é+$/);
  });

  it("takes an answer with id 0 only for a game that always sends that id", async () => {
    const palworld = () => game((socket) => socket.write(packet(0, 0, "Welcome to Pal Server")));
    expect(await (await palworld()).run("Info", PASSWORD, { zeroId: true })).toEqual({
      receipt: "answered",
      answer: "Welcome to Pal Server",
    });
    expect(await (await palworld()).run("Info")).toMatchObject({ receipt: "unknown" });
    // A refused login still has id -1.
    expect(await (await palworld()).run("Info", "wrong", { zeroId: true })).toEqual({
      receipt: "none",
      code: "login-refused",
    });
  });

  it("waits long enough for HumanitZ, whose login and answers have id 0 and take 3 seconds", async () => {
    const humanitz = () =>
      game(
        (socket) => setTimeout(() => socket.write(packet(0, 0, "2 connected.\r\n")), 3000),
        (socket) =>
          setTimeout(() => {
            socket.write(packet(0, 0, "None"));
            socket.write(packet(0, 2, ""));
          }, 3000),
      );
    const limits = SOURCE_CONSOLE_LIMITS;
    expect(await (await humanitz()).run("info", PASSWORD, { zeroId: true, limits })).toEqual({
      receipt: "answered",
      answer: "2 connected.\r\n",
    });
    expect(await (await humanitz()).run("info", PASSWORD, { limits })).toEqual({
      receipt: "none",
      code: "login-timeout",
    });
  }, 30_000);

  it("takes Conan Exiles' answers: the login's id or 0, and the login's type", async () => {
    let first = 0;
    const conan = (type: number, answerId: () => number) =>
      game(
        (socket) => socket.end(packet(answerId(), type, "Successfully executed: broadcast hi")),
        (socket, id, password) => {
          first = id;
          socket.write(packet(password === PASSWORD ? 0 : -1, 2, "Authenticated."));
        },
      );
    for (const type of [0, 2]) {
      for (const answerId of [() => first, () => 0]) {
        const { run } = await conan(type, answerId);
        expect(await run("broadcast hi", PASSWORD, { zeroId: true })).toEqual({
          receipt: "answered",
          answer: "Successfully executed: broadcast hi",
        });
      }
    }
    const { run, commands } = await conan(2, () => first);
    expect(await run("help", "wrong", { zeroId: true })).toEqual({
      receipt: "none",
      code: "login-refused",
    });
    expect(commands).toEqual([]);
    // Every other game's answer has the command's id and type 0.
    const other = await game((socket) => {
      socket.write(packet(1, 0, "login"));
      socket.write(packet(2, 2, "login"));
    });
    expect(await other.run("status")).toMatchObject({ receipt: "unknown" });
  });

  it("takes nothing that came before the command as its answer, whole or in part", async () => {
    const early = packet(0, 0, "Welcome, admin");
    for (const here of [early.length, 9]) {
      const { run } = await game(
        (socket) => {
          socket.write(early.subarray(here));
          socket.write(packet(0, 0, "players: 0"));
        },
        (socket) => socket.write(Buffer.concat([packet(0, 2, ""), early.subarray(0, here)])),
      );
      expect(await run("Info", PASSWORD, { zeroId: true })).toEqual({
        receipt: "answered",
        answer: "players: 0",
      });
    }
  });

  it("says that an answer is cut unless a pause or the game's close after a packet ends it", async () => {
    const part = packet(0, 0, "one ");
    const limits = { ...SOURCE_CONSOLE_LIMITS, answerMs: 400, quietMs: 100, totalMs: 600 };
    const cut = { receipt: "answered", answer: "one ", truncated: true };
    const answering = async (rest: (socket: Socket) => void) => {
      const { run } = await game((socket) => {
        socket.write(part);
        rest(socket);
      });
      return run("Info", PASSWORD, { zeroId: true, limits });
    };
    const next = packet(0, 0, "two");
    // Half a packet, then nothing more or the end; and a packet that is none.
    expect(await answering((socket) => socket.write(next.subarray(0, 14)))).toEqual(cut);
    expect(await answering((socket) => socket.end(next.subarray(0, 14)))).toEqual(cut);
    expect(await answering((socket) => socket.write(Buffer.alloc(8)))).toEqual(cut);
    // The rest of a packet may take longer than the pause.
    expect(
      await answering((socket) => {
        socket.write(next.subarray(0, 14));
        setTimeout(() => socket.write(next.subarray(14)), 250);
      }),
    ).toEqual({ receipt: "answered", answer: "one two" });
    // A game that never stops sending.
    const endless = await answering((socket) => {
      const timer = setInterval(() => socket.write(part), 50);
      socket.on("close", () => clearInterval(timer));
    });
    expect(endless).toMatchObject({ receipt: "answered", truncated: true });
  });

  it("never takes a late answer to one command of a session as the next one's", async () => {
    const { run, commands } = await game((socket, _id, command) => {
      socket.write(packet(0, 0, `${command}: first`));
      setTimeout(() => {
        if (!socket.destroyed) socket.write(packet(0, 0, `${command}: late`));
      }, 300);
    });
    const adapter = createCommandSessionAdapter("source", (command, password) =>
      run(command, password, { zeroId: true }),
    );
    expect(
      await adapter.runSession([{ command: "Info" }, { command: "Save" }], { password: PASSWORD }),
    ).toEqual([
      { receipt: "answered", answer: "Info: first" },
      { receipt: "answered", answer: "Save: first" },
    ]);
    // Without an answer to the first command, the second never leaves.
    const silent = await game((socket) =>
      setTimeout(() => {
        if (!socket.destroyed) socket.write(packet(0, 0, "late"));
      }, 600),
    );
    const slow = createCommandSessionAdapter("source", (command, password) =>
      silent.run(command, password, { zeroId: true }),
    );
    expect(
      await slow.runSession([{ command: "Info" }, { command: "Save" }], { password: PASSWORD }),
    ).toEqual([
      { receipt: "unknown", code: "timeout-after-send" },
      { receipt: "none", code: "timeout-after-send" },
    ]);
    expect(silent.commands).toEqual(["Info"]);
    expect(commands).toEqual(["Info", "Save"]);
  });

  it("carries Palworld's and Conan Exiles' player lists and kicks", async () => {
    let kicked = false;
    const palworld = await game((socket, _id, command) => {
      if (command.startsWith("KickPlayer")) kicked = true;
      const roster = kicked ? PALWORLD_LIST_AFTER_KICK_BOB : PALWORLD_LIST_TWO;
      socket.write(packet(0, 0, command === "ShowPlayers" ? roster : "Kicked."));
    });
    const dialect = createPalworldDialect({
      adapter: createCommandSessionAdapter("source", (command, password) =>
        palworld.run(command, password, { zeroId: true }),
      ),
      redact: (text) => text,
    });
    const [, bob] = PALWORLD_LIST_TWO.split("\n").slice(1);
    const playerName = bob?.split(",")[0] ?? "";
    expect(await dialect.run("players.list", {}, { password: PASSWORD })).toMatchObject({
      ok: true,
    });
    expect(
      await dialect.run(
        "players.kick",
        { playerId: PALWORLD_STEAM_BOB, playerName },
        { password: PASSWORD },
      ),
    ).toMatchObject({ ok: true });
    expect(palworld.commands).toEqual([
      "ShowPlayers",
      "ShowPlayers",
      `KickPlayer ${PALWORLD_STEAM_BOB}`,
      "ShowPlayers",
    ]);

    // Conan Exiles: the login has id 0, and an answer the login's id and type.
    const conan = await game(
      (socket) => socket.write(packet(1, 2, CONAN_LIST_TWO)),
      (socket) => socket.write(packet(0, 2, "Authenticated.")),
    );
    const own = createConanDialect({
      adapter: createCommandSessionAdapter("source", (command, password) =>
        conan.run(command, password, { zeroId: true }),
      ),
      redact: (text) => text,
    });
    expect(await own.run("players.list", {}, { password: PASSWORD })).toMatchObject({ ok: true });
  });

  it("masks the answer before it cuts it", async () => {
    const mask = (text: string) => text.split(PASSWORD).join("[REDACTED]");
    for (const before of [16_384 - 30, 16_384 - 5, 16_384]) {
      const { run } = await game((socket, id) => {
        const text = `${"x".repeat(before)}${PASSWORD}${"y".repeat(5000)}`;
        for (let at = 0; at < text.length; at += 4000) {
          socket.write(packet(id, 0, text.slice(at, at + 4000)));
        }
      });
      const result = await run("cvarlist", PASSWORD, { mask });
      expect(result).toMatchObject({ receipt: "answered", truncated: true });
      expect(result.answer).not.toContain(PASSWORD.slice(0, 4));
    }
  });

  it("sends nothing after a refused, silent or broken login", async () => {
    const refusing = await game(() => {});
    expect(await refusing.run("status", "wrong")).toEqual({
      receipt: "none",
      code: "login-refused",
    });
    const silent = await game(
      () => {},
      () => {},
    );
    expect(await silent.run("status")).toEqual({ receipt: "none", code: "login-timeout" });
    const broken = await game(
      () => {},
      (socket) => socket.write(Buffer.from("HTTP/1.1 400 Bad Request\r\n\r\n")),
    );
    expect((await broken.run("status")).receipt).toBe("none");
    for (const one of [refusing, silent, broken]) expect(one.commands).toEqual([]);
  });

  it("says unreachable when nothing listens", async () => {
    const { run } = await game(() => {});
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(await run("status")).toEqual({ receipt: "none", code: "unreachable" });
  });
});
