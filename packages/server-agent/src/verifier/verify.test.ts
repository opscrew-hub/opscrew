import { createHash } from "node:crypto";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signLink } from "./sign";
import { type LinkKeys, type RefusalReason, verifyLink } from "./verify";

/**
 * Counts every HMAC the verifier computes (SC-7602), and records the byte lengths of each
 * `timingSafeEqual` comparison, so the MAC is shown compared in constant time on 32 raw bytes.
 */
const hmacCalls = vi.hoisted(() => ({ count: 0, compared: [] as [number, number][] }));
vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return {
    ...crypto,
    createHmac: (...args: Parameters<typeof crypto.createHmac>) => {
      hmacCalls.count += 1;
      return crypto.createHmac(...args);
    },
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      hmacCalls.compared.push([a.byteLength, b.byteLength]);
      return crypto.timingSafeEqual(a, b);
    },
  };
});

afterEach(() => {
  hmacCalls.count = 0;
  hmacCalls.compared = [];
});

/** A 64-hex secret made at run time, so no secret-shaped literal is committed. */
function hexKey(seed: string): string {
  return createHash("sha256").update(fakeSecret("generic-password", seed)).digest("hex");
}

const secret = hexKey("links-k1");
const NOW = 1_767_225_000;
const EXP = NOW + 300;
const keys: LinkKeys = new Map([
  ["k1", { secret: Buffer.from(secret, "hex") }],
  ["old", { secret: Buffer.from(hexKey("links-old"), "hex"), until: NOW }],
]);

/** A valid link's request URI for `path`, signed now. */
function link(path: string, exp = EXP, kid = "k1"): string {
  return signLink({ path, exp, kid, secret: kid === "k1" ? secret : hexKey(`links-${kid}`) });
}

/** The link's query split into its three parameters, for cases that rewrite one of them. */
function parts(uri: string): { path: string; exp: string; kid: string; sig: string } {
  const [path = "", query = ""] = uri.split("?");
  const params = new URLSearchParams(query);
  return {
    path,
    exp: params.get("exp") ?? "",
    kid: params.get("kid") ?? "",
    sig: params.get("sig") ?? "",
  };
}

const valid = link("/a");
const { sig } = parts(valid);

/**
 * Checks one request: `undefined` expects it accepted, a reason expects that refusal. Every refusal
 * before the MAC must leave the HMAC counter at 0 and call no `timingSafeEqual`; an accepted link or
 * a wrong MAC computes one HMAC and compares it once with `timingSafeEqual` on two 32-byte buffers.
 */
function expectOutcome(
  input: { method?: string; uri: string; now?: number },
  expected: RefusalReason | undefined,
): void {
  hmacCalls.count = 0;
  hmacCalls.compared = [];
  const result = verifyLink({
    method: input.method ?? "GET",
    uri: input.uri,
    now: input.now ?? NOW,
    keys,
  });
  expect(result).toEqual(expected === undefined ? { ok: true } : { ok: false, reason: expected });
  const reachesMac = expected === undefined || expected === "mac";
  expect(hmacCalls.count).toBe(reachesMac ? 1 : 0);
  expect(hmacCalls.compared).toEqual(reachesMac ? [[32, 32]] : []);
}

describe("verifyLink, in the plan's order of checks", () => {
  describe("the method (FR-7618)", () => {
    it.each(["GET", "HEAD"])("accepts %s", (method) => {
      expectOutcome({ method, uri: valid }, undefined);
    });

    it.each(["POST", "PUT", "DELETE", "get", "", "GET, GET"])("refuses %j", (method) => {
      expectOutcome({ method, uri: valid }, "method");
    });
  });

  describe("the path's length (FR-7619)", () => {
    it("accepts 2,048 characters", () => {
      expectOutcome({ uri: link(`/${"a".repeat(2047)}`) }, undefined);
    });

    it("refuses 2,049 characters", () => {
      expectOutcome({ uri: link(`/${"a".repeat(2048)}`) }, "length");
    });
  });

  describe("the path's form (FR-7619)", () => {
    it.each([
      "/a",
      "/a/b.c",
      "/%C3%A9.pdf",
      "/x~y_z-1.txt",
      "/invoices/2026/a.pdf",
      "/a%20b.txt",
      "/%252E%252E/x",
    ])("accepts %s", (path) => {
      expectOutcome({ uri: link(path) }, undefined);
    });

    it.each([
      ["a double slash", "/a//b"],
      ["a leading double slash", "//a"],
      ["a dot segment", "/a/./b"],
      ["a dot-dot segment", "/a/../b"],
      ["a final dot segment", "/a/.."],
      ["an encoded slash", "/a%2Fb"],
      ["a lower-case encoded slash", "/a%2fb"],
      ["an encoded backslash", "/a%5Cb"],
      ["an encoded dot", "/%2E%2E/a"],
      ["an encoded NUL", "/a%00b"],
      ["an encoded control byte", "/a%1Fb"],
      ["an encoded DEL", "/a%7Fb"],
      ["lower-case hex", "/%c3%a9.pdf"],
      ["a trailing slash", "/a/"],
      ["a bare slash", "/"],
      ["a raw space", "/a b.txt"],
      ["a raw backslash", "/a\\b"],
      ["a cut escape", "/a%2"],
      ["a non-hex escape", "/a%GG"],
      ["a raw non-ASCII character", "/é.pdf"],
      ["no leading slash", "a"],
      ["an empty path", ""],
    ])("refuses %s (%j)", (_name, path) => {
      expectOutcome({ uri: `${path}?exp=${EXP}&kid=k1&sig=${sig}` }, "path");
    });
  });

  describe("the query's shape (FR-7617)", () => {
    it("accepts the parameters in any order", () => {
      const { path, exp, kid } = parts(valid);
      expectOutcome({ uri: `${path}?sig=${sig}&kid=${kid}&exp=${exp}` }, undefined);
    });

    it.each([
      ["no query", "/a"],
      ["an empty query", "/a?"],
      ["exp missing", `/a?kid=k1&sig=${sig}`],
      ["kid missing", `/a?exp=${EXP}&sig=${sig}`],
      ["sig missing", `/a?exp=${EXP}&kid=k1`],
      ["exp repeated", `/a?exp=${EXP}&exp=${EXP}&kid=k1&sig=${sig}`],
      ["kid repeated", `/a?exp=${EXP}&kid=k1&kid=k1&sig=${sig}`],
      ["sig repeated", `/a?exp=${EXP}&kid=k1&sig=${sig}&sig=${sig}`],
      ["an extra parameter", `/a?exp=${EXP}&kid=k1&sig=${sig}&x=1`],
      ["an empty parameter", `/a?exp=${EXP}&&kid=k1&sig=${sig}`],
      ["a parameter without a value", `/a?exp=${EXP}&kid=k1&sig=${sig}&x`],
      ["an encoded name", `/a?%65xp=${EXP}&kid=k1&sig=${sig}`],
      ["an upper-case name", `/a?EXP=${EXP}&kid=k1&sig=${sig}`],
    ])("refuses %s", (_name, uri) => {
      expectOutcome({ uri }, "query");
    });
  });

  describe("exp's form (FR-7617)", () => {
    it.each([
      ["empty", ""],
      ["a plus sign", `+${EXP}`],
      ["a minus sign", `-${EXP}`],
      ["a decimal point", `${EXP}.0`],
      ["13 digits", `0${String(EXP).padStart(12, "0")}`],
      ["an exponent", "1e10"],
      ["a space", `${EXP}%20`],
    ])("refuses %s", (_name, exp) => {
      expectOutcome({ uri: `/a?exp=${exp}&kid=k1&sig=${sig}` }, "exp");
    });

    it("takes 12 digits with leading zeros as a form, leaving the rest to the MAC", () => {
      expectOutcome({ uri: link("/a", EXP).replace(`exp=${EXP}`, `exp=00${EXP}`) }, "mac");
    });
  });

  describe("time (FR-7620)", () => {
    it("accepts now = exp + 30", () => {
      expectOutcome({ uri: valid, now: EXP + 30 }, undefined);
    });

    it("refuses now = exp + 31", () => {
      expectOutcome({ uri: valid, now: EXP + 31 }, "expired");
    });

    it("accepts exp = now + 900", () => {
      expectOutcome({ uri: link("/a", NOW + 900) }, undefined);
    });

    it("refuses exp = now + 901, whatever the signature", () => {
      expectOutcome({ uri: link("/a", NOW + 901) }, "too-far");
    });
  });

  describe("kid (FR-7617, FR-7622)", () => {
    it("accepts 8 characters of a-z0-9", () => {
      const eightKeys: LinkKeys = new Map([["abcd0123", { secret: Buffer.from(secret, "hex") }]]);
      const uri = signLink({ path: "/a", exp: EXP, kid: "abcd0123", secret });
      expect(verifyLink({ method: "GET", uri, now: NOW, keys: eightKeys })).toEqual({ ok: true });
    });

    it.each([
      ["upper-case", "K1"],
      ["9 characters", "abcd01234"],
      ["empty", ""],
      ["a dash", "k-1"],
    ])("refuses %s", (_name, kid) => {
      expectOutcome({ uri: `/a?exp=${EXP}&kid=${kid}&sig=${sig}` }, "kid");
    });

    it("refuses an unknown key id", () => {
      expectOutcome({ uri: `/a?exp=${EXP}&kid=k2&sig=${sig}` }, "unknown-key");
    });

    it("accepts a key up to its until, and refuses it after", () => {
      const uri = link("/a", EXP, "old");
      expectOutcome({ uri, now: NOW }, undefined);
      expectOutcome({ uri, now: NOW + 1 }, "key-expired");
    });
  });

  describe("sig's form (FR-7617)", () => {
    it.each([
      ["upper-case", sig.toUpperCase()],
      ["63 characters", sig.slice(1)],
      ["65 characters", `${sig}0`],
      ["not hex", `${sig.slice(1)}g`],
      ["empty", ""],
    ])("refuses %s", (_name, value) => {
      expectOutcome({ uri: `/a?exp=${EXP}&kid=k1&sig=${value}` }, "sig");
    });
  });

  describe("the MAC (FR-7618, FR-7621)", () => {
    it("refuses a changed signature", () => {
      const changed = `${sig.slice(0, -1)}${sig.endsWith("0") ? "1" : "0"}`;
      expectOutcome({ uri: `/a?exp=${EXP}&kid=k1&sig=${changed}` }, "mac");
    });

    it("refuses a changed path", () => {
      expectOutcome({ uri: `/b?exp=${EXP}&kid=k1&sig=${sig}` }, "mac");
    });

    it("refuses a changed exp", () => {
      expectOutcome({ uri: `/a?exp=${EXP - 1}&kid=k1&sig=${sig}` }, "mac");
    });

    it("refuses another key's signature", () => {
      expectOutcome({ uri: link("/a", EXP, "k2").replace("kid=k2", "kid=k1") }, "mac");
    });
  });
});

describe("signLink and verifyLink", () => {
  it("agree on 1,000 random paths and times", () => {
    const alphabet = "ABCXYZabcxyz0189._~-";
    const escapes = ["%20", "%C3", "%A9", "%41", "%FF"];
    let seed = 7;
    const next = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed % n;
    };
    for (let i = 0; i < 1000; i += 1) {
      const segments = Array.from({ length: 1 + next(4) }, () => {
        let segment = "";
        while (segment === "" || segment === "." || segment === "..") {
          segment = Array.from({ length: 1 + next(12) }, () =>
            next(5) === 0 ? (escapes[next(escapes.length)] ?? "") : alphabet[next(alphabet.length)],
          ).join("");
        }
        return segment;
      });
      const path = `/${segments.join("/")}`;
      const now = 1_700_000_000 + next(100_000_000);
      const exp = now - 30 + next(931);
      const uri = signLink({ path, exp, kid: "k1", secret });
      expect(verifyLink({ method: "GET", uri, now, keys }), uri).toEqual({ ok: true });
    }
  });
});
