import { createHash, createHmac } from "node:crypto";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { scramVerifier } from "./scram";

const parts = (verifier: string) => {
  const [, iterations, salt, stored = "", server = ""] =
    /^SCRAM-SHA-256\$(\d+):([^$]+)\$([^:]+):(.+)$/.exec(verifier) ?? [];
  return {
    iterations,
    salt,
    stored: Buffer.from(stored, "base64"),
    server: Buffer.from(server, "base64"),
  };
};

describe("a SCRAM-SHA-256 verifier", () => {
  it("answers RFC 7677's example login", () => {
    const salt = "W22ZaJ0SNY7soEsUEjb6gQ==";
    const nonce = "rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
    const exchange = `n=user,r=rOprNGfwEbeRWgbNEkqO,r=${nonce},s=${salt},i=4096,c=biws,r=${nonce}`;
    const verifier = parts(scramVerifier("pencil", Buffer.from(salt, "base64")));
    expect(verifier).toMatchObject({ iterations: "4096", salt });

    const sign = (key: Buffer) => createHmac("sha256", key).update(exchange).digest();
    expect(sign(verifier.server).toString("base64")).toBe(
      "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=",
    );
    // The client's proof and its signature give the key whose hash the server keeps.
    const proof = Buffer.from("dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=", "base64");
    const signature = sign(verifier.stored);
    const key = Buffer.from(proof.map((byte, i) => byte ^ (signature[i] ?? 0)));
    expect(createHash("sha256").update(key).digest()).toEqual(verifier.stored);
  });

  it("is the same for the same password, and another one for another", () => {
    const [one, other] = ["one", "other"].map((name) => fakeSecret("generic-password", name));
    const verifier = scramVerifier(one as string);
    expect(scramVerifier(one as string)).toBe(verifier);
    expect(parts(scramVerifier(other as string)).salt).not.toBe(parts(verifier).salt);
    expect(verifier).not.toContain(one);
  });
});
