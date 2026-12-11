import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { signedString, signLink } from "./sign";
import { verifyLink } from "./verify";

/**
 * The guide's test vector (docs/guide/signed-links.md). The key is all zeros, so it is no secret;
 * an app checks its own signer against these values.
 */
const VECTOR = {
  secret: "0".repeat(64),
  kid: "k1",
  path: "/invoices/2026/a.pdf",
  exp: 1_767_225_600,
  signed: "OPSCREW-STORAGE-1\nGET\n/invoices/2026/a.pdf\n1767225600",
  sig: "2f4687965d7df233133c5af3faf5c7a1bb6bb54eae395c945b265afcbd11ebc6",
};

const hasOpenssl = spawnSync("openssl", ["version"], { encoding: "utf8" }).status === 0;

describe("the guide's test vector", () => {
  it("signs the four lines joined by LF, with no trailing LF", () => {
    expect(signedString(VECTOR.path, String(VECTOR.exp))).toBe(VECTOR.signed);
  });

  it("gives the documented link, which the verifier accepts", () => {
    const uri = signLink(VECTOR);
    expect(uri).toBe(`${VECTOR.path}?exp=${VECTOR.exp}&kid=${VECTOR.kid}&sig=${VECTOR.sig}`);
    const keys = new Map([[VECTOR.kid, { secret: Buffer.from(VECTOR.secret, "hex") }]]);
    expect(verifyLink({ method: "GET", uri, now: VECTOR.exp, keys })).toEqual({ ok: true });
  });

  it.skipIf(!hasOpenssl)(
    "matches openssl's HMAC-SHA256 (skipped when openssl isn't on PATH)",
    () => {
      const run = spawnSync(
        "openssl",
        ["dgst", "-sha256", "-mac", "HMAC", "-macopt", `hexkey:${VECTOR.secret}`],
        { input: VECTOR.signed, encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      expect(run.stdout.trim().split(/\s+/).at(-1)).toBe(VECTOR.sig);
    },
  );
});

if (!hasOpenssl) {
  console.warn("openssl is not on PATH: the test vector is not checked against openssl here.");
}
