// The game-rcon container test's runner (feature 091, T9116). It runs inside a container and drives
// a rendered game agent's request handler, the agent's own module with only its start replaced by
// exports:
//
//   node game-rcon-runner.mjs docker <module> <inspect.json>   handleAction of game-agent.mjs. A
//                                     socket here stands in for the Docker proxy: it answers the
//                                     one inspect the agent may ask for with the file's text,
//                                     read again each time.
//   node game-rcon-runner.mjs native <module>   createAgent's message handler, behind a fake
//                                     WebSocket, with the agent's real read, audit and execute (so
//                                     sudo and the data helper) and its real UDP socket.
//
// It reads one request per line on standard input and writes one JSON line per request on
// standard output. Its first line is the agent's hello.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, modulePath, inspectPath] = process.argv.slice(2);
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

let answer;
if (mode === "docker") {
  const proxy = createServer((request, response) => {
    const allowed =
      request.method === "GET" &&
      request.url === `/containers/${process.env.OPSCREW_PROJECT}-app-1/json`;
    response.writeHead(allowed ? 200 : 403).end(allowed ? readFileSync(inspectPath, "utf8") : "");
  });
  const socketPath = process.env.DOCKER_HOST.replace("unix://", "");
  await new Promise((resolve) => proxy.listen(socketPath, resolve));
  proxy.unref();
  const agent = await import(modulePath);
  const bounds = agent.loadBounds();
  out({ type: "hello", ...agent.controlsHello?.(bounds) });
  answer = (request) => agent.handleAction(bounds, request);
} else if (mode === "native") {
  const agent = await import(modulePath);
  const frames = [];
  const sockets = [];
  class Socket extends EventEmitter {
    bufferedAmount = 0;
    constructor() {
      super();
      sockets.push(this);
    }
    send(raw) {
      frames.push(JSON.parse(raw));
    }
    terminate() {}
  }
  const tick = agent.createAgent({
    env: process.env,
    read: agent.read,
    audit: agent.audit,
    execute: agent.execute,
    WebSocket: Socket,
  });
  // As the agent's own timer: it connects once it has written RCON's settings into the config.
  for (let tries = 0; sockets.length === 0 && tries < 200; tries++) {
    tick();
    await sleep(100);
  }
  const [socket] = sockets;
  if (socket === undefined) throw new Error("The agent opened no connection: check its bounds and credentials.");
  socket.emit("open");
  out(frames.shift());
  answer = async (request) => {
    const [onMessage] = socket.listeners("message");
    await onMessage(Buffer.from(JSON.stringify(request)), false);
    return frames.shift();
  };
} else {
  throw new Error(`Unknown mode ${JSON.stringify(mode)}: use docker or native.`);
}

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() !== "") out(await answer(JSON.parse(line)));
}
