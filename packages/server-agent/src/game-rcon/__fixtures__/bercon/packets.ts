/**
 * Synthetic BERCon datagrams (feature 091, T9106), built by their own encoder with `node:zlib`'s
 * CRC32, so the adapter's tests never check its framing against itself. The framing is BattlEye's
 * BERCon protocol document's (research.md R4): 'B', 'E', a CRC32 of the bytes after it, 0xFF, then
 * the payload. The CRC is written little-endian, which the document doesn't say; T9110's
 * transcripts settle it, and this file changes with the adapter's framing if they differ.
 */
import { crc32 } from "node:zlib";

/** 'B', 'E', the CRC32 and 0xFF. */
export const HEADER_BYTES = 7;

/** The most answer text a command may get (16 KiB). */
export const MAX_ANSWER_BYTES = 16_384;

/** A datagram around the given payload: bytes and text (UTF-8), in order. */
export function datagram(...payload: (number | string | Uint8Array)[]): Uint8Array {
  const body = Buffer.concat(
    payload.map((part) =>
      typeof part === "number"
        ? Buffer.of(part)
        : typeof part === "string"
          ? Buffer.from(part, "utf8")
          : Buffer.from(part),
    ),
  );
  const bytes = Buffer.alloc(HEADER_BYTES + body.length);
  bytes.write("BE", 0, "latin1");
  bytes[6] = 0xff;
  body.copy(bytes, HEADER_BYTES);
  bytes.writeUInt32LE(crc32(bytes.subarray(6)), 2);
  return new Uint8Array(bytes);
}

/** The login accepted: 0x00, 0x01. */
export const loginAccepted = (): Uint8Array => datagram(0x00, 0x01);

/** The login refused: 0x00, 0x00. */
export const loginRefused = (): Uint8Array => datagram(0x00, 0x00);

/** A login answer with a status that is neither (malformed). */
export const loginOtherStatus = (): Uint8Array => datagram(0x00, 0x05);

/** A command acknowledged without a body: 0x01 and its sequence number. */
export const ack = (seq: number): Uint8Array => datagram(0x01, seq);

/** A command acknowledged with a body. */
export const ackWith = (seq: number, body: string): Uint8Array => datagram(0x01, seq, body);

/** One part of a split answer: 0x01, the sequence number, 0x00, the count, the index, the text. */
export const part = (seq: number, count: number, index: number, text: string): Uint8Array =>
  datagram(0x01, seq, 0x00, count, index, text);

/** The texts of the three-part answer, in order. */
export const THREE_PARTS = ["Part one of the answer, ", "part two, ", "and part three."] as const;

/** A three-part answer to the command with this sequence number, parts in index order. */
export const threePartAnswer = (seq: number): Uint8Array[] =>
  THREE_PARTS.map((text, index) => part(seq, THREE_PARTS.length, index, text));

/** A server message: 0x02, its sequence number, the text. */
export const serverMessage = (seq: number, text: string): Uint8Array => datagram(0x02, seq, text);

/** A copy of a datagram with one of its CRC's bytes changed. */
export function withBadCrc(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes);
  copy[2] = (copy[2] ?? 0) ^ 0xff;
  return copy;
}

/** A copy of a datagram whose header is wrong where `at` says, with a CRC that still matches. */
export function withWrongHeader(bytes: Uint8Array, at: "E" | "FF" = "E"): Uint8Array {
  const copy = Buffer.from(bytes);
  if (at === "E") copy[1] = 0x58;
  else {
    copy[6] = 0xfe;
    copy.writeUInt32LE(crc32(copy.subarray(6)), 2);
  }
  return new Uint8Array(copy);
}

/** An acknowledgement with a body over 16 KiB: a datagram past the bound. */
export const oversizedAck = (seq: number): Uint8Array =>
  ackWith(seq, "a".repeat(MAX_ANSWER_BYTES + 1));

/** What a client datagram is, as the fake reads it. */
export type ClientKind = "login" | "command" | "logout" | "message-ack" | "other";

/** One datagram the client sent, read by this file's own decoder. */
export interface ClientDatagram {
  readonly bytes: Uint8Array;
  /** Whether 'B', 'E', the CRC32 (little-endian, of the bytes after it) and 0xFF check out. */
  readonly valid: boolean;
  readonly kind: ClientKind;
  /** A command's sequence number, or the acknowledged server message's. */
  readonly seq?: number;
  /** The login's password, or the command's text. */
  readonly body: string;
}

/** Reads a client's datagram. */
export function readClientDatagram(bytes: Uint8Array): ClientDatagram {
  const data = Buffer.from(bytes);
  const valid =
    data.length >= HEADER_BYTES + 1 &&
    data[0] === 0x42 &&
    data[1] === 0x45 &&
    data[6] === 0xff &&
    data.readUInt32LE(2) === crc32(data.subarray(6));
  const copy = new Uint8Array(bytes);
  if (!valid) return { bytes: copy, valid, kind: "other", body: "" };
  const type = data[HEADER_BYTES];
  if (type === 0x00) {
    return { bytes: copy, valid, kind: "login", body: data.toString("utf8", HEADER_BYTES + 1) };
  }
  const seq = data[HEADER_BYTES + 1];
  if (type === 0x01 && seq !== undefined) {
    const body = data.toString("utf8", HEADER_BYTES + 2);
    return { bytes: copy, valid, kind: body === "@logout" ? "logout" : "command", seq, body };
  }
  if (type === 0x02 && seq !== undefined && data.length === HEADER_BYTES + 2) {
    return { bytes: copy, valid, kind: "message-ack", seq, body: "" };
  }
  return { bytes: copy, valid, kind: "other", body: "" };
}
