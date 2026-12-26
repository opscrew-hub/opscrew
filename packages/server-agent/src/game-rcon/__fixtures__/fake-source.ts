/**
 * A fake Source RCON server over the injected TCP transport (feature 091, T9105). It records every
 * byte and packet the client writes, and answers each login and command with what its script
 * gives: chunks of bytes (so a test can drop, delay, corrupt or split any packet), a close, or an
 * error, each after an optional delay on the (fake) timers.
 */
import type { ConnectTcp, RconTcpSocket } from "../transport";

/** One packet the client wrote, as the fake parsed it. */
export interface ClientPacket {
  readonly size: number;
  readonly id: number;
  readonly type: number;
  readonly body: string;
}

/** One thing the fake does in answer: send bytes, close the connection, or fail it. */
export type FakeOut =
  | { readonly bytes: Uint8Array; readonly afterMs?: number }
  | { readonly close: true; readonly afterMs?: number }
  | { readonly error: Error; readonly afterMs?: number };

/** How the fake behaves. */
export interface FakeSourceScript {
  /** `refuse`: the connection fails; `hang`: it never connects. Default: it connects. */
  readonly connect?: "refuse" | "hang";
  /** What follows the login packet. Default: nothing (a test always says). */
  readonly login?: (packet: ClientPacket) => readonly FakeOut[];
  /** What follows the n-th command packet (0-based). Default: nothing. */
  readonly command?: (packet: ClientPacket, index: number) => readonly FakeOut[];
  /** What follows an empty `SERVERDATA_RESPONSE_VALUE` (type 0) follow-up packet. Default: nothing. */
  readonly probe?: (packet: ClientPacket, index: number) => readonly FakeOut[];
}

/** Splits bytes into chunks at the given offsets, each sent as its own `data` event. */
export function split(bytes: Uint8Array, ...at: number[]): FakeOut[] {
  const edges = [0, ...at, bytes.length];
  return edges.slice(0, -1).map((start, i) => ({ bytes: bytes.subarray(start, edges[i + 1]) }));
}

/** An `ECONNREFUSED` error, as Node's net emits it, optionally with a message of the test's. */
export function connectionRefused(message = "connect ECONNREFUSED"): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: "ECONNREFUSED", syscall: "connect" });
}

class FakeTcpSocket implements RconTcpSocket {
  private readonly listeners = new Map<string, ((value: never) => void)[]>();
  private pending = Buffer.alloc(0);

  constructor(private readonly server: FakeSourceServer) {}

  on(event: "connect" | "close", listener: () => void): this;
  on(event: "data", listener: (chunk: Uint8Array) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: string, listener: (value: never) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  /** Delivers an event as the socket would. */
  emit(event: string, value?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never);
  }

  write(data: Uint8Array): boolean {
    if (this.server.destroyed) {
      this.server.writesAfterEnd++;
      return false;
    }
    this.server.written.push(new Uint8Array(data));
    this.pending = Buffer.concat([this.pending, data]);
    while (this.pending.length >= 4) {
      const size = this.pending.readInt32LE(0);
      if (this.pending.length < 4 + size) break;
      const packet: ClientPacket = {
        size,
        id: this.pending.readInt32LE(4),
        type: this.pending.readInt32LE(8),
        body: this.pending.toString("utf8", 12, 4 + size - 2),
      };
      this.pending = this.pending.subarray(4 + size);
      this.server.packets.push(packet);
      this.answer(packet);
    }
    return true;
  }

  destroy(): this {
    if (this.server.destroyed) return this;
    this.server.destroyed = true;
    this.server.destroyCount++;
    queueMicrotask(() => this.emit("close"));
    return this;
  }

  private answer(packet: ClientPacket): void {
    const script = this.server.script;
    const outs =
      packet.type === 3
        ? (script.login?.(packet) ?? [])
        : packet.type === 0
          ? (script.probe?.(packet, this.server.probes - 1) ?? [])
          : (script.command?.(packet, this.server.commands - 1) ?? []);
    for (const out of outs) {
      const deliver = () => {
        if (this.server.destroyed) return;
        if ("bytes" in out) this.emit("data", Buffer.from(out.bytes));
        else if ("error" in out) {
          this.emit("error", out.error);
          this.destroy();
        } else this.destroy();
      };
      if (out.afterMs === undefined) queueMicrotask(deliver);
      else setTimeout(deliver, out.afterMs);
    }
  }
}

/** The fake server: hand its `connectTcp` to the adapter, then read what the client did. */
export class FakeSourceServer {
  /** Each connection the client opened, as `host:port`. */
  readonly connections: string[] = [];
  /** Every chunk the client wrote, in order. */
  readonly written: Uint8Array[] = [];
  /** Every packet the client wrote, parsed. */
  readonly packets: ClientPacket[] = [];
  /** Writes the client tried after the connection ended. */
  writesAfterEnd = 0;
  destroyed = false;
  destroyCount = 0;

  constructor(readonly script: FakeSourceScript) {}

  /** The client's login packets (type 3). */
  get logins(): number {
    return this.packets.filter((packet) => packet.type === 3).length;
  }

  /** The client's command packets (type 2). */
  get commands(): number {
    return this.packets.filter((packet) => packet.type === 2).length;
  }

  /** The client's `SERVERDATA_RESPONSE_VALUE` follow-up probe packets (type 0). */
  get probes(): number {
    return this.packets.filter((packet) => packet.type === 0).length;
  }

  /** Every byte the client wrote. */
  get wire(): Uint8Array {
    return new Uint8Array(Buffer.concat(this.written));
  }

  readonly connectTcp: ConnectTcp = ({ host, port }) => {
    this.connections.push(`${host}:${port}`);
    const socket = new FakeTcpSocket(this);
    if (this.script.connect === "refuse") {
      queueMicrotask(() => {
        socket.emit("error", connectionRefused());
        socket.destroy();
      });
    } else if (this.script.connect !== "hang") {
      queueMicrotask(() => socket.emit("connect"));
    }
    return socket;
  };
}
