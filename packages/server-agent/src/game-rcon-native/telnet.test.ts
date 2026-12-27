import { connect, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { runTelnetCommand, TELNET_LIMITS } from "./telnet";

/** One console command over 7 Days to Die's Telnet console (#601), against a fake game. */

const PASSWORD = "a1B2".repeat(8);
const LOOPBACK = [127, 0, 0, 1].join(".");
const BANNER =
  "*** Connected with 7DTD server.\r\n*** Server version: V 2.0\r\n\r\nPress 'help' to get a list of all commands. Press 'exit' to end session.\r\n\r\n";
const log = (text: string, kind = "INF") => `2026-12-25T12:00:00 123.456 ${kind} ${text}\r\n`;
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function game(
  answer: (socket: Socket, command: string) => void,
  login: (socket: Socket, password: string) => void = (socket, password) =>
    socket.write(
      password === PASSWORD
        ? `Logon successful.\r\n\r\n\r\n\r\n${BANNER}`
        : "Password incorrect, please enter password:\r\n",
    ),
) {
  const lines: string[] = [];
  const server = createServer((socket) => {
    let text = "";
    socket.on("error", () => {});
    socket.write("Please enter ");
    setTimeout(() => socket.write("password:\r\n"), 10);
    socket.on("data", (chunk) => {
      text += chunk.toString();
      for (let end = text.indexOf("\r\n"); end !== -1; end = text.indexOf("\r\n")) {
        const line = text.slice(0, end);
        text = text.slice(end + 2);
        lines.push(line);
        if (lines.length === 1) login(socket, line);
        else answer(socket, line);
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const run = (command: string, mask = (text: string) => text) =>
    runTelnetCommand(
      {
        connectTcp: connect,
        host: LOOPBACK,
        port,
        mask,
        limits: { ...TELNET_LIMITS, loginMs: 300, answerMs: 400, quietMs: 200 },
      },
      command,
      PASSWORD,
    );
  return { run, lines };
}

describe("runTelnetCommand", () => {
  it("logs in once and keeps the answer apart from the log lines in between", async () => {
    const { run, lines } = await game((socket, command) => {
      socket.write(log("Player joined"));
      socket.write(
        log(`Executing command '${command}' by Telnet from 127.0.0.1:${socket.remotePort}`),
      );
      socket.write("0. id=171, Bob\r\nTotal of 1 in ");
      socket.write(`the game\r\n${log("Time: 12.5m FPS: 30", "WRN")}`);
    });
    expect(await run("listplayers")).toEqual({
      receipt: "answered",
      answer: "0. id=171, Bob\nTotal of 1 in the game",
    });
    expect(lines).toEqual([PASSWORD, "listplayers"]);
  });

  it("takes the game's own word that it ran a command with nothing to say", async () => {
    const { run } = await game((socket, command) =>
      socket.write(
        log(`Executing command '${command}' by Telnet from 127.0.0.1:${socket.remotePort}`),
      ),
    );
    expect(await run("saveworld")).toEqual({ receipt: "acknowledged" });
  });

  it("doesn't take another session's command for its own", async () => {
    for (const from of [
      () => "Executing command 'saveworld' by Telnet from 127.0.0.1:1",
      (port?: number) => `Executing command 'lp' by Telnet from 127.0.0.1:${port}`,
    ]) {
      const { run } = await game((socket) => socket.write(log(from(socket.remotePort))));
      expect(await run("saveworld")).toEqual({ receipt: "unknown", code: "timeout-after-send" });
    }
  });

  it("takes no player's chat for the game's own words", async () => {
    const chat = (words: string) =>
      log(`Chat (from 'Steam_1', entity id '171', to 'Global'): 'Bob': ${words}`);
    const said = ["Password incorrect, please enter password:", "Too many failed login attempts!"];
    let resolveLate: (() => void) | undefined;
    const lateDone = new Promise<void>((resolve) => {
      resolveLate = resolve;
    });
    const { run, lines } = await game(
      (socket) => {
        void lateDone.then(() => {
          if (!socket.destroyed) socket.write("Total of 0 in the game\r\n");
        });
      },
      (socket) => {
        socket.write(said.map(chat).join(""));
        socket.write(chat("Press 'exit' to end session."));
        // The greeting's packet ends inside a line of the log; finish that line before answering.
        const late = chat("hello");
        socket.write(`Logon successful.\r\n\r\n${BANNER}${late.slice(0, 40)}`);
        setTimeout(() => {
          if (!socket.destroyed) socket.write(late.slice(40));
          resolveLate?.();
        }, 30);
      },
    );
    expect(await run("lp")).toEqual({ receipt: "answered", answer: "Total of 0 in the game" });
    expect(lines).toEqual([PASSWORD, "lp"]);
  });

  it("doesn't take the log for an answer", async () => {
    const { run } = await game((socket) => socket.write(log("Player joined")));
    expect(await run("lp")).toEqual({ receipt: "unknown", code: "timeout-after-send" });
  });

  it("sends a refused password once, and no command", async () => {
    for (const words of [
      "Password incorrect, please enter password:\r\n",
      "Too many failed login attempts!\r\n",
    ]) {
      const { run, lines } = await game(
        () => {},
        (socket) => socket.write(words),
      );
      expect(await run("lp")).toEqual({ receipt: "none", code: "login-refused" });
      expect(lines).toEqual([PASSWORD]);
    }
  });

  it("sends the command only once the game's greeting has ended", async () => {
    const { run, lines } = await game(
      () => {},
      (socket) => socket.write("Logon successful.\r\n"),
    );
    expect(await run("lp")).toEqual({ receipt: "none", code: "login-timeout" });
    expect(lines).toEqual([PASSWORD]);
  });

  it("says that a command may have run when the game closes the connection", async () => {
    const { run } = await game((socket) => socket.end());
    expect(await run("shutdown")).toEqual({ receipt: "unknown", code: "closed-after-send" });
  });

  it("masks the answer", async () => {
    const { run } = await game((socket) => socket.write(`TelnetPassword = ${PASSWORD}\r\n`));
    const result = await run("gg", (text) => text.replaceAll(PASSWORD, "[REDACTED]"));
    expect(result).toEqual({ receipt: "answered", answer: "TelnetPassword = [REDACTED]" });
  });
});
