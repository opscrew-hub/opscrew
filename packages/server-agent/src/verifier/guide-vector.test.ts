/**
 * Verifies the signing test vector and example signers documented in `docs/guide/signed-links.md`
 * against the verifier's reference implementation (076, T7628).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { signedString, signLink } from "./sign";
import { verifyLink } from "./verify";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const GUIDE_PATH = path.join(ROOT, "docs/guide/signed-links.md");

function parseTableField(markdown: string, field: string): string {
  const match = new RegExp(`^\\|\\s*\`${field}\`\\s*\\|\\s*\`([^\`]+)\`\\s*\\|$`, "m").exec(
    markdown,
  );
  if (match?.[1] === undefined) {
    throw new Error(`Missing \`${field}\` row in docs/guide/signed-links.md test vector table.`);
  }
  return match[1];
}

function parseCodeBlockAfter(markdown: string, heading: RegExp, lang: string): string {
  const start = heading.exec(markdown);
  if (start === null) {
    throw new Error(`Missing section matching ${heading} in docs/guide/signed-links.md.`);
  }
  const rest = markdown.slice(start.index + start[0].length);
  const block = new RegExp(`\`\`\`${lang}\\r?\\n([\\s\\S]*?)\\r?\\n\`\`\``).exec(rest);
  if (block?.[1] === undefined) {
    throw new Error(`Missing \`\`\`${lang} block after ${heading} in docs/guide/signed-links.md.`);
  }
  return block[1].replaceAll("\r\n", "\n");
}

const hasShellAndOpenssl =
  spawnSync("sh", ["-c", "command -v openssl >/dev/null 2>&1 && command -v awk >/dev/null 2>&1"], {
    encoding: "utf8",
  }).status === 0;

describe("docs/guide/signed-links.md test vector and example signers (T7628)", () => {
  const guide = readFileSync(GUIDE_PATH, "utf8");
  const secret = parseTableField(guide, "secret");
  const kid = parseTableField(guide, "kid");
  const filePath = parseTableField(guide, "path");
  const exp = Number(parseTableField(guide, "exp"));
  const sig = parseTableField(guide, "sig");
  const documentedSigned = parseCodeBlockAfter(guide, /Signed string[^\n]*:/, "text");
  const documentedUri = parseCodeBlockAfter(guide, /Resulting request URI:/, "text");

  it("matches signLink and verifyLink for GET and HEAD", () => {
    expect(secret).toBe("0".repeat(64));
    expect(kid).toBe("k1");
    expect(filePath).toBe("/invoices/2026/a.pdf");
    expect(exp).toBe(1_767_225_600);

    expect(signedString(filePath, String(exp))).toBe(documentedSigned);

    const uri = signLink({ path: filePath, exp, kid, secret });
    expect(uri).toBe(documentedUri);
    expect(uri).toBe(`${filePath}?exp=${exp}&kid=${kid}&sig=${sig}`);

    const keys = new Map([[kid, { secret: Buffer.from(secret, "hex") }]]);
    expect(verifyLink({ method: "GET", uri, now: exp, keys })).toEqual({ ok: true });
    expect(verifyLink({ method: "HEAD", uri, now: exp, keys })).toEqual({ ok: true });
  });

  it("keeps both example signers under 15 lines", () => {
    const shSigner = parseCodeBlockAfter(guide, /### Shell \(`openssl`\)/, "sh");
    const jsSigner = parseCodeBlockAfter(guide, /### Node\.js/, "js");
    expect(shSigner.split("\n").length).toBeLessThan(15);
    expect(jsSigner.split("\n").length).toBeLessThan(15);
  });

  it.skipIf(!hasShellAndOpenssl)(
    "runs the documented shell signer with openssl and matches the test vector",
    () => {
      const shSigner = parseCodeBlockAfter(guide, /### Shell \(`openssl`\)/, "sh");
      const baseUrl = "https://files.example.com";
      const run = spawnSync("sh", ["-c", shSigner], {
        encoding: "utf8",
        env: {
          ...process.env,
          STORAGE_LINK_BASE_URL: baseUrl,
          STORAGE_LINK_KEY_ID: kid,
          STORAGE_LINK_SECRET: secret,
          FILE_PATH: filePath,
          EXPIRES_AT: String(exp),
        },
      });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout.trim()).toBe(`${baseUrl}${documentedUri}`);
    },
  );
});
