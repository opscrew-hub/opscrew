/**
 * What today's client wrote on the wire, captured for the adapter's comparison (feature 091, T9105).
 *
 * Captured on 2026-12-17 by running `rconCommand` from
 * `packages/iac-templates/src/runtime/game-agent-script.ts` (main at 2a2d86f8e) against a loopback
 * server that answered the login with {@link LEGACY_SERVER_LOGIN} and the command with
 * {@link LEGACY_SERVER_ANSWER}, with the password `fakeSecret("generic-password", "rcon")` and the
 * command `status`. The client wrote two chunks, the login and then the command. The password's
 * bytes are left out here and put back by the test (`<password>` below).
 */

/** The password the capture used, by its fake-secret kind and seed. */
export const LEGACY_PASSWORD = { kind: "generic-password", seed: "rcon" } as const;

/** The command the capture sent. */
export const LEGACY_COMMAND = "status";

/** The client's bytes, in hex, in order; `<password>` stands for the password's UTF-8 bytes. */
export const LEGACY_CLIENT_HEX = [
  // The login: size 35, id 1, type 3, the password, two NULs.
  "23000000 01000000 03000000 <password> 0000",
  // The command: size 16, id 2, type 2, "status", two NULs.
  "10000000 02000000 02000000 737461747573 0000",
] as const;

/** The server's answer to the login: an empty type 0 packet, then type 2 with the login's id. */
export const LEGACY_SERVER_LOGIN =
  "0a000000 01000000 00000000 0000" + " 0a000000 01000000 02000000 0000";

/** The server's answer to the command: type 0, id 2, "hostname: fixture". */
export const LEGACY_SERVER_ANSWER =
  "1b000000 02000000 00000000 686f73746e616d653a2066697874757265 0000";

/** The answer the captured client returned. */
export const LEGACY_ANSWER = "hostname: fixture";

/** Hex with spaces to bytes. */
export function fromHex(hex: string): Uint8Array {
  return new Uint8Array(Buffer.from(hex.replaceAll(" ", ""), "hex"));
}

/** The captured client bytes with the given password put back. */
export function legacyClientBytes(password: string): Uint8Array {
  const passwordHex = Buffer.from(password, "utf8").toString("hex");
  return fromHex(LEGACY_CLIENT_HEX.map((chunk) => chunk.replace("<password>", passwordHex)).join(""));
}
