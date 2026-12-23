/**
 * Synthetic Source RCON packets (feature 091, T9105), built by their own encoder so the adapter's
 * tests never check it against itself. Little-endian size, id and type, the body, two NULs.
 */

/** The ids the adapter uses: the login's, then one per step from 2 (as `rconCommand` did). */
export const LOGIN_ID = 1;
export const FIRST_COMMAND_ID = 2;

/** A server's packet with the given id, type and body. */
export function sourcePacket(id: number, type: number, body: string | Uint8Array): Uint8Array {
  const text = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  const packet = Buffer.alloc(14 + text.length);
  packet.writeInt32LE(10 + text.length, 0);
  packet.writeInt32LE(id, 4);
  packet.writeInt32LE(type, 8);
  text.copy(packet, 12);
  return new Uint8Array(packet);
}

/** Joins packets into one chunk, as a server's single write. */
export function concat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

/** A login answered by an empty type 0 packet, then the login's packet (type 2, its id). */
export const loginAccepted = (): Uint8Array =>
  concat(sourcePacket(LOGIN_ID, 0, ""), sourcePacket(LOGIN_ID, 2, ""));

/** A refused login: the empty type 0 packet, then type 2 with id -1. */
export const loginRefused = (): Uint8Array =>
  concat(sourcePacket(LOGIN_ID, 0, ""), sourcePacket(-1, 2, ""));

/** A login answer with an id that is neither the login's nor -1. */
export const loginOtherId = (): Uint8Array => sourcePacket(7, 2, "");

/** An answer (type 0) to the command with the given id. */
export const answer = (id: number, body: string): Uint8Array => sourcePacket(id, 0, body);

/** An empty answer to the command with the given id. */
export const emptyAnswer = (id: number): Uint8Array => sourcePacket(id, 0, "");

/** The most answer text a command may get (8 KiB). */
export const MAX_ANSWER_BYTES = 8192;

/** A body of `length` bytes of printable text. */
export const bodyOf = (length: number): string => "a".repeat(length);

/** A packet over 4 KiB, which the new adapter reads (today's client capped it at 4 KiB). */
export const over4KiB = (id: number): Uint8Array => answer(id, bodyOf(4096 + 512));

/** A packet over 8 KiB of body: `oversized`, never read. */
export const oversized = (id: number): Uint8Array => answer(id, bodyOf(MAX_ANSWER_BYTES + 1));

/** A packet whose size says 10 bytes but whose last two bytes aren't NULs. */
export function withoutNuls(id: number): Uint8Array {
  const packet = sourcePacket(id, 0, "");
  packet[12] = 0x41;
  packet[13] = 0x42;
  return packet;
}

/** A packet whose size field is under the 10 bytes every packet has. */
export function undersized(id: number): Uint8Array {
  const packet = sourcePacket(id, 0, "");
  new DataView(packet.buffer, packet.byteOffset).setInt32(0, 9, true);
  return packet;
}

/** The first `length` bytes of a packet: a truncated one. */
export const truncated = (packet: Uint8Array, length: number): Uint8Array =>
  packet.subarray(0, length);
