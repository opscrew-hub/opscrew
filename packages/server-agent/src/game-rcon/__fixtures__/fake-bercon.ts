/**
 * A fake BERCon server over the injected UDP transport (feature 091, T9106). It records every
 * datagram the client sends, checks each one's header and CRC with its own decoder
 * (`bercon/packets.ts`, CRC32 from `node:zlib`), and answers each login and command with what its
 * script gives: datagrams (so a test can drop, delay, corrupt or split any answer) or a socket
 * error, each after an optional delay on the (fake) timers.
 */
import type { CreateUdpSocket, RconUdpSocket } from "../transport";
import { type ClientDatagram, readClientDatagram } from "./bercon/packets";

/** One datagram the client sent, with when the (fake) clock says it left. */
export interface SentDatagram extends ClientDatagram {
  readonly at: number;
}

/** One thing the fake does in answer: send a datagram, or fail the socket. */
export type FakeOut =
  | { readonly datagram: Uint8Array; readonly afterMs?: number }
  | { readonly error: Error; readonly afterMs?: number };

/** How the fake behaves. */
export interface FakeBerconScript {
  /** `refuse`: the connect fails; `hang`: it never completes. Default: it connects. */
  readonly connect?: "refuse" | "hang";
  /** What follows the n-th login datagram (0-based). Default: nothing (a test always says). */
  readonly login?: (datagram: SentDatagram, index: number) => readonly FakeOut[];
  /** What follows the n-th command datagram (0-based; `@logout` isn't one). Default: nothing. */
  readonly command?: (datagram: SentDatagram, index: number) => readonly FakeOut[];
  /** The error the socket's `send` reports for a datagram, after the fake recorded it. */
  readonly sendError?: (datagram: SentDatagram) => Error | undefined;
  /** `@logout`'s `send` never calls back. */
  readonly logoutHangs?: boolean;
}

/** An error as Node's dgram reports it, with a message of the test's. */
export function socketError(message = "recvmsg ECONNREFUSED"): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: "ECONNREFUSED", syscall: "recvmsg" });
}

class FakeUdpSocket implements RconUdpSocket {
  private readonly listeners = new Map<string, ((value: never) => void)[]>();

  constructor(private readonly server: FakeBerconServer) {}

  connect(port: number, address: string, callback: (error?: Error) => void): void {
    this.server.connections.push(`${address}:${port}`);
    if (this.server.script.connect === "hang") return;
    const refused = this.server.script.connect === "refuse";
    queueMicrotask(() => callback(refused ? socketError("connect EINVAL") : undefined));
  }

  on(event: "message", listener: (message: Uint8Array) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: string, listener: (value: never) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  send(message: Uint8Array, callback: (error: Error | null) => void): void {
    if (this.server.closed) {
      this.server.sendsAfterClose++;
      queueMicrotask(() => callback(new Error("Not running")));
      return;
    }
    const datagram: SentDatagram = { ...readClientDatagram(message), at: Date.now() };
    this.server.datagrams.push(datagram);
    this.server.timeline.push(
      datagram.seq === undefined ? datagram.kind : `${datagram.kind} ${datagram.seq}`,
    );
    const error = this.server.script.sendError?.(datagram);
    if (datagram.kind !== "logout" || !this.server.script.logoutHangs) {
      queueMicrotask(() => callback(error ?? null));
    }
    this.answer(datagram);
  }

  close(): void {
    this.server.closeCount++;
    this.server.timeline.push("close");
  }

  private emit(event: string, value: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never);
  }

  private answer(datagram: SentDatagram): void {
    const { script } = this.server;
    let outs: readonly FakeOut[] = [];
    if (datagram.kind === "login") {
      outs = script.login?.(datagram, this.server.logins.length - 1) ?? [];
    } else if (datagram.kind === "command") {
      outs = script.command?.(datagram, this.server.commands.length - 1) ?? [];
    }
    for (const out of outs) {
      const deliver = () => {
        if (this.server.closed) return;
        if ("datagram" in out) this.emit("message", Buffer.from(out.datagram));
        else this.emit("error", out.error);
      };
      if (out.afterMs === undefined) queueMicrotask(deliver);
      else setTimeout(deliver, out.afterMs);
    }
  }
}

/** The fake server: hand its `createUdpSocket` to the adapter, then read what the client did. */
export class FakeBerconServer {
  /** Each connect the client made, as `host:port`. */
  readonly connections: string[] = [];
  /** Every datagram the client sent, in order, read by the fake's own decoder. */
  readonly datagrams: SentDatagram[] = [];
  /** What the client did, in order: each datagram's kind (and sequence number), and the close. */
  readonly timeline: string[] = [];
  /** Sockets the client created. */
  sockets = 0;
  /** Sends the client tried after it closed the socket. */
  sendsAfterClose = 0;
  closeCount = 0;

  constructor(readonly script: FakeBerconScript) {}

  get closed(): boolean {
    return this.closeCount > 0;
  }

  /** The client's login datagrams. */
  get logins(): SentDatagram[] {
    return this.datagrams.filter((datagram) => datagram.kind === "login");
  }

  /** The client's command datagrams, without `@logout`. */
  get commands(): SentDatagram[] {
    return this.datagrams.filter((datagram) => datagram.kind === "command");
  }

  /** The client's `@logout` datagrams. */
  get logouts(): SentDatagram[] {
    return this.datagrams.filter((datagram) => datagram.kind === "logout");
  }

  /** The sequence numbers of the server messages the client acknowledged, in order. */
  get messageAcks(): number[] {
    return this.datagrams.flatMap((datagram) =>
      datagram.kind === "message-ack" && datagram.seq !== undefined ? [datagram.seq] : [],
    );
  }

  readonly createUdpSocket: CreateUdpSocket = () => {
    this.sockets++;
    return new FakeUdpSocket(this);
  };
}
