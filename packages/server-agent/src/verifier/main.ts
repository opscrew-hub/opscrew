/**
 * The storage link verifier's entry, bundled into `verifier.mjs`: it wires the keys file, the clock
 * and `node:http` into the verifier's server on port 8080, logs one line a minute with counts by
 * reason, and closes on SIGTERM.
 */
import { readFile, stat } from "node:fs/promises";
import { KEYS_FILE, keyStore } from "./keys";
import { createVerifierServer } from "./server";

/** The port Caddy's `forward_auth` asks, on the verifier's internal network only. */
const PORT = 8080;
/** How often the counts by reason are logged. */
const REPORT_MS = 60_000;

const keys = keyStore({
  path: KEYS_FILE,
  fs: {
    stat: async (path) => {
      const found = await stat(path);
      return { mtimeMs: found.mtimeMs, size: found.size, ino: found.ino };
    },
    readFile: (path) => readFile(path, "utf8"),
  },
  now: () => Date.now(),
});

const { server, report } = createVerifierServer({ keys, now: () => Date.now() });

const timer = setInterval(() => {
  const line = report();
  if (line !== undefined) process.stdout.write(`${line}\n`);
}, REPORT_MS);

process.once("SIGTERM", () => {
  clearInterval(timer);
  server.close();
  server.closeAllConnections();
});

server.listen(PORT, "0.0.0.0", () => {
  process.stdout.write(`OpsCrew's link verifier listens on port ${PORT}.\n`);
});
