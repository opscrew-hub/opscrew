/**
 * The transports the RCON adapters reach the game through (feature 091, plan.md D2). Only types:
 * the agent hands the adapters Node's `net.connect` and `dgram.createSocket`, and the tests hand
 * them fakes, so no test opens a socket to anything but a fake server in its own process.
 */

/** The part of Node's `net.Socket` the `source` adapter uses. */
export interface RconTcpSocket {
  /** This end's port, once connected. */
  readonly localPort?: number | undefined;
  write(data: Uint8Array): unknown;
  on(event: "connect", listener: () => void): unknown;
  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  destroy(): unknown;
}

/** Node's `net.connect`, or a fake in tests: opens one TCP connection to `host:port`. */
export type ConnectTcp = (options: { host: string; port: number }) => RconTcpSocket;

/** The part of Node's `dgram.Socket` the `bercon` adapter uses (connected, so it hears one peer). */
export interface RconUdpSocket {
  connect(port: number, address: string, callback: (error?: Error) => void): void;
  send(message: Uint8Array, callback: (error: Error | null) => void): void;
  on(event: "message", listener: (message: Uint8Array) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  close(): void;
}

/** Node's `dgram.createSocket`, or a fake in tests. */
export type CreateUdpSocket = (type: "udp4") => RconUdpSocket;
