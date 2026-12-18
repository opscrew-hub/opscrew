/**
 * The agent's game query (feature 090, plan.md D4 to D6, spec FR-9013 and FR-9023): one query in
 * flight, its result reused for 10 seconds, cleared when the game stops, and nothing sent for a
 * protocol this code doesn't speak. Bundled into the agents' fragment.
 */
import { type CreateQuerySocket, queryA2s } from "./exchange";
import type { GameQuerySample } from "./schema";

/** The protocols this code speaks. */
export const GAME_QUERY_PROTOCOLS_SPOKEN = ["a2s"] as const;

/** How long a query's result is reused after it ends (plan.md D5): at most 6 queries a minute. */
export const GAME_QUERY_REUSE_MS = 10_000;

/** A protocol name as the sample's schema reads it. */
const PROTOCOL_NAME = /^[a-z0-9-]{1,32}$/;

/** What the agent hands over: the bounds' query, the fixed host, the socket maker and the clock. */
export interface GameQueryOptions {
  /** From the root-owned bounds manifest, never from a request. */
  readonly query: { readonly protocol: string; readonly port: number };
  /** Fixed in the agent's script: the loopback address natively, the game's service in Docker. */
  readonly host: string;
  readonly createSocket: CreateQuerySocket;
  /** The clock, in milliseconds since the epoch. */
  readonly now: () => number;
}

/** The game query of one agent. */
export interface GameQuery {
  /** The sample for `status`. Only a running game is queried; otherwise `stopped`. Never rejects. */
  sample(running: boolean): Promise<GameQuerySample>;
}

/**
 * Makes the agent's game query. Throws when the bounds' protocol isn't a protocol name, so a
 * sample can always name it.
 */
export function createGameQuery(options: GameQueryOptions): GameQuery {
  const { query, host, createSocket, now } = options;
  const { protocol, port } = query;
  if (typeof protocol !== "string" || !PROTOCOL_NAME.test(protocol)) {
    throw new Error(
      "The game query's protocol must be 1 to 32 lowercase letters, digits or hyphens.",
    );
  }
  const spoken = (GAME_QUERY_PROTOCOLS_SPOKEN as readonly string[]).includes(protocol);
  let inFlight: Promise<GameQuerySample> | undefined;
  let kept: { readonly sample: GameQuerySample; readonly endedAt: number } | undefined;
  // Bumped when the game stops, so a query that was running then isn't kept.
  let run = 0;

  const bare = (state: "stopped" | "unsupported"): GameQuerySample => ({
    v: 1,
    protocol,
    state,
    sampledAt: new Date(now()).toISOString(),
  });

  return {
    sample(running) {
      if (!spoken) return Promise.resolve(bare("unsupported"));
      if (!running) {
        kept = undefined;
        run++;
        return Promise.resolve(bare("stopped"));
      }
      if (inFlight) return inFlight;
      if (kept) {
        // A clock stepped back gives a negative age: query again rather than trust the kept one.
        const age = now() - kept.endedAt;
        if (age >= 0 && age < GAME_QUERY_REUSE_MS) return Promise.resolve(kept.sample);
      }
      const startedIn = run;
      inFlight = queryA2s({ createSocket, host, port, now }).then((result) => {
        // Frozen: every caller in the window gets this one object.
        const sample = Object.freeze(result);
        inFlight = undefined;
        kept = startedIn === run ? { sample, endedAt: now() } : undefined;
        return sample;
      });
      return inFlight;
    },
  };
}
