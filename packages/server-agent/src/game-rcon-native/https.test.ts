import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { HTTPS_LIMITS, runHttpsCommand } from "./https";

/** One console command over Satisfactory's HTTPS API (#601), against a fake of it over HTTP. */

const TOKEN = `ewoJInBsIjogIkFQSVRva2VuIgp9.${"0aF9".repeat(16)}`;
const LOOPBACK = [127, 0, 0, 1].join(".");
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function game(answer: (response: ServerResponse, request: IncomingMessage) => void) {
  const seen: { path?: string; auth?: string; type?: string; body: unknown }[] = [];
  const options: Record<string, unknown>[] = [];
  const server = createServer((incoming, response) => {
    let text = "";
    incoming.on("data", (chunk) => {
      text += chunk;
    });
    incoming.on("end", () => {
      const { authorization: auth, "content-type": type } = incoming.headers;
      seen.push({ path: incoming.url, auth, type, body: JSON.parse(text) });
      answer(response, incoming);
    });
  });
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const run = (mask = (text: string) => text) =>
    runHttpsCommand(
      {
        request: (o, onResponse) => {
          options.push({ ...o });
          const { rejectUnauthorized: _, ...plain } = o;
          return request(plain, onResponse);
        },
        host: LOOPBACK,
        port,
        mask,
        limits: { ...HTTPS_LIMITS, loginMs: 200, answerMs: 300, maxReadBytes: 60_000 },
      },
      "server.SaveGame x",
      TOKEN,
    );
  return { run, seen, options };
}
const json = (status: number, body: unknown) => (response: ServerResponse) =>
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

describe("runHttpsCommand", () => {
  it("asks the game's API to run the command, with the token in its header", async () => {
    const { run, seen, options } = await game(
      json(200, { data: { CommandResult: "Saved.\r\n", ReturnValue: true } }),
    );
    expect(await run()).toEqual({ receipt: "answered", answer: "Saved.\r\n" });
    expect(seen).toEqual([
      {
        path: "/api/v1",
        auth: `Bearer ${TOKEN}`,
        type: "application/json",
        body: { function: "RunCommand", data: { Command: "server.SaveGame x" } },
      },
    ]);
    // The game signs its certificate itself; the caller has checked who holds the port.
    expect(options[0]).toMatchObject({ rejectUnauthorized: false, method: "POST" });
  });

  it("tells a command that ran without a word from one that failed", async () => {
    const quiet = await game(json(200, { data: { commandResult: "", returnValue: true } }));
    expect(await quiet.run()).toEqual({ receipt: "acknowledged" });
    for (const [words, answer] of [
      ["", "The game gave no reason."],
      ["No such map", "No such map"],
    ]) {
      const failed = await game(json(200, { data: { CommandResult: words, ReturnValue: false } }));
      expect(await failed.run()).toEqual({ receipt: "answered", answer, failed: true });
    }
  });

  it("knows a refused token, with nothing run", async () => {
    for (const status of [401, 403]) {
      const { run, seen } = await game(json(status, { errorCode: "invalid_token" }));
      expect(await run()).toEqual({ receipt: "none", code: "login-refused" });
      expect(seen).toHaveLength(1);
    }
  });

  it("gives the game's own reason for another refusal", async () => {
    const { run } = await game(
      json(400, { errorCode: "wrong_command", errorMessage: `No such command ${TOKEN}` }),
    );
    expect(await run((text) => text.replaceAll(TOKEN, "[REDACTED]"))).toEqual({
      receipt: "answered",
      answer: "wrong_command: No such command [REDACTED]",
      failed: true,
    });
  });

  it("says that a command may have run after an answer it can't read, or none", async () => {
    const page = await game((response) => response.writeHead(200).end("<html>"));
    expect(await page.run()).toEqual({ receipt: "unknown", code: "malformed" });
    const long = await game((response) => response.writeHead(200).end("x".repeat(70_000)));
    expect(await long.run()).toEqual({ receipt: "unknown", code: "oversized" });
    const silent = await game(() => {});
    expect(await silent.run()).toEqual({ receipt: "unknown", code: "timeout-after-send" });
    const cut = await game((response) => response.destroy());
    expect(await cut.run()).toEqual({ receipt: "unknown", code: "closed-after-send" });
  });
});
