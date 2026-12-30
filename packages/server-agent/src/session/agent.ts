/**
 * The agent from start to stop: it checks its environment, loads the redactor, and keeps its one
 * connection to the dashboard until it is stopped. `main.ts` gives it the real dependencies.
 */
import { dockerApi, type EngineTransport } from "../docker/api";
import { type OpenUpgrade, runConnection } from "../ws/client";
import { readAgentEnv } from "./env";
import { EventLimiter } from "./events";
import type { AgentFiles, Clock, HostMemory } from "./io";
import { EnvRedaction } from "./redaction";
import { startSession } from "./session";

/** How often the env files are checked for a change, besides at each request. */
const REDACTION_REFRESH_MS = 10_000;

export interface AgentDeps {
  env: Record<string, string | undefined>;
  /** `hello.agent`. */
  agentVersion: string;
  files: AgentFiles;
  /** The Engine API over the proxy's socket at `socketPath`. */
  engine(socketPath: string): EngineTransport;
  hostMemory(): HostMemory;
  open: OpenUpgrade;
  clock: Clock;
  sleep(ms: number): Promise<void>;
  random(): number;
  randomBytes(size: number): Uint8Array;
  /** The agent's own output: what it does, never a value or a log line. */
  log(line: string): void;
  /** Aborted on SIGTERM: the connection closes with 1001 and the agent ends. */
  signal: AbortSignal;
}

/**
 * Runs the agent and answers its exit code: 1 when a variable is missing or malformed or the env
 * files can't be read, at start or at a later check, else 0 once `signal` aborts. After the
 * dashboard refused the token it stays idle until then: the next deploy restarts it.
 */
export async function runAgent(deps: AgentDeps): Promise<number> {
  const read = readAgentEnv(deps.env);
  if (!read.ok) {
    deps.log(read.message);
    return 1;
  }
  const { config } = read;
  const redaction = new EnvRedaction(deps.files, config.token);
  const log = (line: string): void => deps.log(redaction.redact(line));
  try {
    await redaction.refresh();
  } catch (error) {
    log((error as Error).message);
    return 1;
  }
  // One rate limit for the agent's life, whichever connection sends the events.
  const limiter = new EventLimiter();
  const docker = dockerApi({
    transport: deps.engine(config.dockerSocket),
    project: config.project,
    services: config.services,
  });
  // An env file it can't read any more stops the agent with 1, so Compose starts it again and the
  // start-up check applies: it never sends what it couldn't mask.
  let code = 0;
  const unmasked = new AbortController();
  const signal = AbortSignal.any([deps.signal, unmasked.signal]);
  const stopRefresh = deps.clock.every(REDACTION_REFRESH_MS, () => {
    redaction.refresh().catch((error: unknown) => {
      if (unmasked.signal.aborted) return;
      log((error as Error).message);
      code = 1;
      unmasked.abort();
    });
  });
  const ended = await runConnection({
    url: config.url,
    token: config.token,
    open: deps.open,
    now: () => deps.clock.now(),
    sleep: deps.sleep,
    random: deps.random,
    randomBytes: deps.randomBytes,
    log,
    after: (ms, run) => deps.clock.after(ms, run),
    signal,
    connected: (connection) =>
      startSession(
        {
          config,
          agentVersion: deps.agentVersion,
          docker,
          hostMemory: deps.hostMemory,
          redaction,
          files: deps.files,
          clock: deps.clock,
          limiter,
        },
        connection,
      ),
  });
  if (ended === "refused") await aborted(signal);
  stopRefresh();
  return code;
}

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
