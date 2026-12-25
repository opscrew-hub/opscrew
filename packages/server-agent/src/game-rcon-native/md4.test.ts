import { describe, expect, it } from "vitest";
import { hmacMd4, md4 } from "./md4";

/** MD4 and HMAC-MD4 for DarkPlaces' console (#601). */

describe("md4", () => {
  it("gives RFC 1320's own test values", () => {
    for (const [text, hash] of [
      ["", "31d6cfe0d16ae931b73c59d7e0c089c0"],
      ["abc", "a448017aaf21d8525fc10ae87aa6729d"],
      ["abcdefghijklmnopqrstuvwxyz", "d79e1c308aa5bbcdeea8ed63df412da9"],
      ["1234567890".repeat(8), "e33b4ddc9c38f2199c3e7b164fcc0536"],
    ] as const) {
      expect(md4(Buffer.from(text)).toString("hex")).toBe(hash);
    }
  });
});

describe("hmacMd4", () => {
  it("gives what OpenSSL's MD4 gives", () => {
    expect(hmacMd4("abcDEF123", Buffer.from("chal lenge status")).toString("hex")).toBe(
      "2291f34bc4057445d68eaf1574130034",
    );
  });
});
