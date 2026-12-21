/**
 * One A2S_INFO exchange with the game (feature 090, plan.md D4 and D5, research.md R6 and R8): a
 * fresh connected UDP socket, the request, at most one challenge round, and a deadline over the
 * whole exchange. No imports but the codec and a type: it is bundled into the agents' fragment, and
 * the agent hands it Node's `dgram.createSocket` and its clock.
 */
import { type A2sInfo, a2sInfoRequest, parseA2sInfoReply, parseA2sReply } from "./a2s";
import type { GameQuerySample } from "./schema";

/** The whole exchange's deadline, the challenge round included: fixed, not an option (plan.md D5). */
export const A2S_DEADLINE_MS = 1500;

/** The part of Node's `dgram.Socket` the exchange uses. */
export interface QuerySocket {
  connect(port: number, address: string, callback: (error?: Error) => void): void;
  send(message: Uint8Array, callback: (error: Error | null) => void): void;
  on(event: "message", listener: (message: Uint8Array) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  close(): void;
}

/** Node's `dgram.createSocket`, or a fake in tests. */
export type CreateQuerySocket = (type: "udp4") => QuerySocket;

/** What one exchange needs. The host and the port come only from here. */
export interface QueryA2sOptions {
  readonly createSocket: CreateQuerySocket;
  readonly host: string;
  readonly port: number;
  /** The clock, in milliseconds since the epoch. */
  readonly now: () => number;
}

type Outcome =
  | { readonly state: "unavailable" | "malformed" }
  | {
      readonly state: "ok";
      readonly players: number;
      readonly maxPlayers: number;
      readonly bots: number;
      readonly map?: string;
    };

/**
 * Asks the game for its counts and map once. Sends at most two datagrams, both on one socket
 * connected to `host:port`, so it receives only from there. Closes the socket on the reply, on an
 * error or at the deadline, whichever comes first, and ignores anything after. Never rejects:
 * `unavailable` for no answer, a refused port or a socket that fails, `malformed` for an answer
 * outside the limits or a second challenge. `sampledAt` is when the attempt ended.
 */
export function queryA2s(options: QueryA2sOptions): Promise<GameQuerySample> {
  const { createSocket, host, port, now } = options;
  return new Promise((resolve) => {
    let socket: QuerySocket | undefined;
    let done = false;
    let challenged = false;

    const finish = (outcome: Outcome) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // Already closed: nothing more to release.
      }
      resolve({ v: 1, protocol: "a2s", sampledAt: new Date(now()).toISOString(), ...outcome });
    };
    const unavailable = () => finish({ state: "unavailable" });
    const send = (request: Uint8Array) => {
      try {
        socket?.send(request, (error) => {
          if (error) unavailable();
        });
      } catch {
        unavailable();
      }
    };

    const timer = setTimeout(unavailable, A2S_DEADLINE_MS);
    try {
      socket = createSocket("udp4");
      // Listeners stay after the end, so a late error can't crash the agent.
      socket.on("error", unavailable);
      socket.on("message", (message) => {
        if (done) return;
        const reply = parseA2sReply(message);
        if (reply.type === "challenge" && !challenged) {
          challenged = true;
          send(a2sInfoRequest(reply.challenge));
        } else if (reply.type === "info") {
          const { type: _, ...counts } = reply;
          finish({ state: "ok", ...counts });
        } else {
          finish({ state: "malformed" });
        }
      });
      socket.connect(port, host, (error) => {
        if (error) unavailable();
        else if (!done) send(a2sInfoRequest());
      });
    } catch {
      unavailable();
    }
  });
}

/** Result of one {@link queryA2sInfo} exchange. Never rejects and never contains `name`. */
export type A2sInfoResult =
  | { readonly state: "ok"; readonly info: A2sInfo }
  | { readonly state: "unavailable" }
  | { readonly state: "malformed" };

/** What one {@link queryA2sInfo} exchange needs. */
export interface QueryA2sInfoOptions {
  readonly createSocket: CreateQuerySocket;
  readonly host: string;
  readonly port: number;
  /** Exchange deadline in milliseconds, challenge round included (defaults to {@link A2S_DEADLINE_MS}). */
  readonly deadlineMs?: number;
}

/**
 * Queries one game server with A2S_INFO for its map, folder, game, max players and optional EDF
 * (`0x80`) advertised game port (feature 092, FR-9250). Never decodes or returns the server's
 * name. Reuses the same single connected `udp4` socket, at-most-one `0x41` challenge round-trip
 * and deadline cleanup as {@link queryA2s}. Never rejects.
 */
export function queryA2sInfo(options: QueryA2sInfoOptions): Promise<A2sInfoResult> {
  const { createSocket, host, port, deadlineMs = A2S_DEADLINE_MS } = options;
  return new Promise((resolve) => {
    let socket: QuerySocket | undefined;
    let done = false;
    let challenged = false;

    const finish = (outcome: A2sInfoResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        // Already closed: nothing more to release.
      }
      resolve(outcome);
    };
    const unavailable = () => finish({ state: "unavailable" });
    const send = (request: Uint8Array) => {
      try {
        socket?.send(request, (error) => {
          if (error) unavailable();
        });
      } catch {
        unavailable();
      }
    };

    const timer = setTimeout(unavailable, deadlineMs);
    try {
      socket = createSocket("udp4");
      socket.on("error", unavailable);
      socket.on("message", (message) => {
        if (done) return;
        const reply = parseA2sInfoReply(message);
        if (reply.type === "challenge" && !challenged) {
          challenged = true;
          send(a2sInfoRequest(reply.challenge));
        } else if (reply.type === "info") {
          finish({ state: "ok", info: reply.info });
        } else {
          finish({ state: "malformed" });
        }
      });
      socket.connect(port, host, (error) => {
        if (error) unavailable();
        else if (!done) send(a2sInfoRequest());
      });
    } catch {
      unavailable();
    }
  });
}
