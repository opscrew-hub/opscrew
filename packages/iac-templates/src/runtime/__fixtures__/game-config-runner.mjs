// The game-config container test's runner (feature 089, T8912). It runs inside a container and
// drives a rendered game agent's typed config-edit handler, the agent's own module with only its
// start replaced by exports:
//
//   node game-config-runner.mjs docker <module>   handleAction(bounds, request) of game-agent.mjs
//   node game-config-runner.mjs native <module>   createAgent's message handler, behind a fake
//                                                 WebSocket, with the agent's real read, audit
//                                                 and execute (so sudo and the data helper)
//
// It reads one request per line on standard input and writes one JSON line per request on
// standard output. Its first line is the agent's hello (native) or its config capability (Docker).
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";

const [mode, modulePath] = process.argv.slice(2);
const agent = await import(modulePath);
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

let answer;
if (mode === "docker") {
  const bounds = agent.loadBounds();
  out({ type: "hello", config: agent.CONFIG_CAPABILITY });
  answer = (request) => agent.handleAction(bounds, request);
} else if (mode === "native") {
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
  tick();
  const socket = sockets[0];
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
