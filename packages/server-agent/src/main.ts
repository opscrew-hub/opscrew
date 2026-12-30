/**
 * The agent's entry, bundled into `agent.mjs`: it only wires the real dependencies (the process's
 * environment, the mounted files, the proxy's socket, `node:https`, the clock) into `runAgent`.
 * SIGTERM closes the connection with 1001 and ends the agent.
 */
import { randomBytes } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { request } from "node:https";
import { freemem, totalmem } from "node:os";
import { socketTransport } from "./docker/socket";
import { AGENT_VERSION } from "./generated/version";
import { runAgent } from "./session/agent";
import type { AgentFiles, Clock } from "./session/io";
import type { OpenUpgrade } from "./ws/client";

/** How long the dashboard has to answer the upgrade. */
const UPGRADE_TIMEOUT_MS = 30_000;
/**
 * How long an open connection may pass no byte either way before the client takes it as lost: the
 * dashboard pings every 20 s, so a minute of silence means a NAT dropped it without a reset.
 */
const SILENCE_TIMEOUT_MS = 60_000;
/** How long a close frame has to leave once the agent stopped. */
const EXIT_GRACE_MS = 2000;

/**
 * The upgrade over `https.request`, checking the dashboard's certificate. `response` gives the
 * status of any answer but 101; `upgrade` gives the socket, with the bytes Node read past the
 * answer's headers put back. The stop's signal ends a connect at once (once the socket is
 * upgraded, Node no longer ties it to the request, so the client's close frame still goes).
 */
const open: OpenUpgrade = (url, headers, signal) =>
  new Promise((resolve, reject) => {
    const req = request({
      hostname: url.hostname.replace(/^\[(.*)\]$/, "$1"),
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers,
      ...(signal !== undefined && { signal }),
    });
    req.setTimeout(UPGRADE_TIMEOUT_MS, () => {
      req.destroy(Object.assign(new Error("The upgrade timed out"), { code: "ETIMEDOUT" }));
    });
    req.on("upgrade", (res, socket, head) => {
      socket.setTimeout(SILENCE_TIMEOUT_MS);
      if (head.length > 0) socket.unshift(head);
      resolve({ status: res.statusCode ?? 0, headers: res.headers, socket });
    });
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
    });
    req.on("error", reject);
    req.end();
  });

const files: AgentFiles = {
  readdir: (path) => readdir(path),
  stat: async (path) => {
    const found = await stat(path);
    // Reading a FIFO would wait forever.
    if (!found.isFile()) throw new Error(`${path} is not a file.`);
    return { mtimeMs: found.mtimeMs, size: found.size };
  },
  readFile: (path) => readFile(path, "utf8"),
};

const clock: Clock = {
  now: () => Date.now(),
  every: (ms, run) => {
    const timer = setInterval(run, ms);
    return () => clearInterval(timer);
  },
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());

/** A pause the stop cuts short, so no timer outlives the agent. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      stop.signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    stop.signal.addEventListener("abort", done, { once: true });
  });
}

const code = await runAgent({
  env: process.env,
  agentVersion: AGENT_VERSION,
  files,
  engine: socketTransport,
  // The kernel's MemTotal and MemAvailable, which are the server's inside a container too.
  hostMemory: () => ({ total: totalmem(), available: freemem() }),
  open,
  clock,
  sleep,
  random: Math.random,
  randomBytes: (size) => randomBytes(size),
  log: (line) => process.stdout.write(`${line}\n`),
  signal: stop.signal,
});
process.exitCode = code;
setTimeout(() => process.exit(code), EXIT_GRACE_MS).unref();
