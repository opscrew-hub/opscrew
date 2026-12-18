/**
 * A fake UDP socket maker for the exchange's and the reuse window's tests (feature 090, T9004). It
 * records every call in order and answers each send with the datagram its script gives, after an
 * optional delay on the (fake) timers.
 */
import type { QuerySocket } from "../exchange";

/** What the fake answers to the n-th send (0-based): a datagram, an error, or nothing. */
export type FakeAnswer =
  | { readonly reply: Uint8Array; readonly afterMs?: number }
  | { readonly error: NodeJS.ErrnoException; readonly afterMs?: number }
  | undefined;

/** How one fake socket behaves. */
export interface FakeSocketScript {
  /** The answer to each send, by its index. Missing entries answer nothing. */
  readonly answers?: readonly FakeAnswer[];
  /** An error the connect callback gets. */
  readonly connectError?: Error;
  /** An error each send callback gets. */
  readonly sendError?: Error;
}

/** One fake socket: its calls, in order, and the datagrams it was given. */
export class FakeSocket implements QuerySocket {
  readonly calls: string[] = [];
  readonly sent: Uint8Array[] = [];
  /** Every argument list `send` got. */
  readonly sendArgs: unknown[][] = [];
  closeCount = 0;
  private readonly listeners = new Map<string, ((value: never) => void)[]>();

  constructor(
    readonly type: string,
    private readonly script: FakeSocketScript,
  ) {}

  connect(port: number, address: string, callback: (error?: Error) => void): void {
    this.calls.push(`connect ${address}:${port}`);
    const error = this.script.connectError;
    queueMicrotask(() => (error ? callback(error) : callback()));
  }

  send(message: Uint8Array, callback: (error: Error | null) => void): void {
    this.sendArgs.push([message, callback]);
    this.calls.push("send");
    const index = this.sent.length;
    this.sent.push(new Uint8Array(message));
    const sendError = this.script.sendError ?? null;
    queueMicrotask(() => callback(sendError));
    const answer = this.script.answers?.[index];
    if (!answer) return;
    const deliver = () =>
      "reply" in answer ? this.emit("message", answer.reply) : this.emit("error", answer.error);
    if (answer.afterMs === undefined) queueMicrotask(deliver);
    else setTimeout(deliver, answer.afterMs);
  }

  on(event: "message", listener: (message: Uint8Array) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: string, listener: (value: never) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  close(): void {
    this.calls.push("close");
    this.closeCount++;
  }

  /** Delivers a datagram or an error as the socket would. */
  emit(event: "message", value: Uint8Array): void;
  emit(event: "error", value: Error): void;
  emit(event: string, value: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never);
  }
}

/** A socket maker that gives each new socket the next script, recording every socket made. */
export function fakeSockets(...scripts: FakeSocketScript[]) {
  const sockets: FakeSocket[] = [];
  const createSocket = (type: "udp4") => {
    const socket = new FakeSocket(type, scripts[sockets.length] ?? scripts.at(-1) ?? {});
    sockets.push(socket);
    return socket;
  };
  return { sockets, createSocket };
}

/** An `ECONNREFUSED` error, as Node's dgram emits it. */
export function connectionRefused(): NodeJS.ErrnoException {
  return Object.assign(new Error("recvmsg ECONNREFUSED"), {
    code: "ECONNREFUSED",
    errno: -111,
    syscall: "recvmsg",
  });
}
