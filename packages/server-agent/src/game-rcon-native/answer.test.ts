import { describe, expect, it } from "vitest";
import { maskedAnswer, withoutPartAtEnd, withoutParts } from "./answer";

/** An RCON answer as it leaves the server (#600). */

const SECRET = "a1b2".repeat(8);
const mask = (text: string) => text.split(SECRET).join("[REDACTED]");
const answer = (text: string, maxBytes = 100) =>
  maskedAnswer(text, { mask, secret: SECRET, maxBytes });

describe("maskedAnswer", () => {
  it("masks before it cuts, wherever the cut falls", () => {
    for (let before = 60; before <= 100; before++) {
      const result = answer(`${"x".repeat(before)}${SECRET} and more ${"y".repeat(80)}`);
      expect(result.truncated).toBe(true);
      expect(result.answer).not.toContain(SECRET.slice(0, 4));
      expect(Buffer.byteLength(result.answer)).toBeLessThanOrEqual(100);
    }
  });

  it("drops an end that begins like the password, however the game ended its answer", () => {
    for (let length = 4; length < SECRET.length; length++) {
      expect(answer(`password: ${SECRET.slice(0, length)}`)).toEqual({
        answer: "password: [REDACTED]",
        truncated: false,
      });
    }
    // A line end or a quote after it stays.
    for (const after of ["\n", '"', '"\r\n', "' ", "`\n\n"]) {
      expect(answer(`password: "${SECRET.slice(0, 12)}${after}`).answer).toBe(
        `password: "[REDACTED]${after}`,
      );
    }
    expect(withoutPartAtEnd('map "de_dust2"\n', SECRET)).toBe('map "de_dust2"\n');
    // Three characters or fewer are ordinary text.
    expect(withoutPartAtEnd("room a1b", SECRET)).toBe("room a1b");
  });

  it("drops a part of the password at either end of the console's lines", () => {
    expect(withoutParts(`${SECRET.slice(9)}" status\nmap de_dust2\n`, SECRET)).toBe(
      '[REDACTED]" status\nmap de_dust2',
    );
    expect(withoutParts(`map\nrcon "${SECRET.slice(0, 20)}\n\n`, SECRET)).toBe(
      'map\nrcon "[REDACTED]',
    );
    expect(withoutParts("map de_dust2\n", SECRET)).toBe("map de_dust2");
  });

  it("keeps a short answer and never cuts inside a character", () => {
    expect(answer("players: 0")).toEqual({ answer: "players: 0", truncated: false });
    expect(answer("é".repeat(60), 99)).toEqual({ answer: "é".repeat(49), truncated: true });
  });
});
