import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { isPgScramSha256Verifier, pgScramSha256Verifier } from "./scram";

describe("PostgreSQL SCRAM-SHA-256 client-side verifier (RFC 7677 / Constitution IV)", () => {
  it("matches the RFC 7677 Section 3 SCRAM-SHA-256 test vector", () => {
    const salt = Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64");
    const verifier = pgScramSha256Verifier("pencil", { salt, iterations: 4096 });
    expect(verifier).toBe(
      "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=",
    );
    expect(isPgScramSha256Verifier(verifier)).toBe(true);
  });

  it("uses random 16-byte salts and never embeds the plaintext password", () => {
    const pw = fakeSecret("generic-password", "scram-test");
    const v1 = pgScramSha256Verifier(pw);
    const v2 = pgScramSha256Verifier(pw);
    expect(isPgScramSha256Verifier(v1)).toBe(true);
    expect(isPgScramSha256Verifier(v2)).toBe(true);
    expect(v1).not.toBe(v2);
    expect(v1).not.toContain(pw);
    expect(v2).not.toContain(pw);
    expect(isPgScramSha256Verifier(pw)).toBe(false);
  });
});
