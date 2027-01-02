/**
 * Releases that the app's server picks up by itself (`environment.signedReleases`, feature 123,
 * FR-12309, ADR 0048): a tag signed by one of these keys is the user's word for a version. Only public
 * keys are here; OpsCrew never sees or stores a private signing key.
 */
import { z } from "zod";
import { cicdHost } from "./cicd-hosts";
import { releasedByUser } from "./no-runner";

/** The kinds of SSH key Git can sign with that OpenSSH still trusts; `sk-` keys need a security key. */
export const SIGNING_KEY_TYPES = [
  "ssh-ed25519",
  "sk-ssh-ed25519@openssh.com",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ecdsa-sha2-nistp256@openssh.com",
  "ssh-rsa",
] as const;

/** The smallest RSA key that may sign a release, in bits. */
const MIN_RSA_BITS = 2048;

/**
 * A key's name. It is the key's identity in OpenSSH's list of allowed signers, where `*`, `?`, `!` and
 * a comma would name other keys than this one.
 */
const KEY_NAME = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/** An OpenSSH public key line: its type, its base64 body and maybe a comment. */
const KEY_LINE = /^(\S+) ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/;

/** The fields of a public key's binary form (RFC 4253, 6.6), or undefined when it is cut or padded. */
function keyFields(body: string): Buffer[] | undefined {
  const blob = Buffer.from(body, "base64");
  if (blob.toString("base64") !== body) return undefined;
  const fields: Buffer[] = [];
  for (let at = 0; at < blob.length; ) {
    if (at + 4 > blob.length) return undefined;
    const end = at + 4 + blob.readUInt32BE(at);
    if (end > blob.length) return undefined;
    fields.push(blob.subarray(at + 4, end));
    at = end;
  }
  return fields;
}

/** Why `line` is no key a release may be signed with; undefined when it is one. Never repeats `line`. */
function signingKeyProblem(line: string): string | undefined {
  if (/PRIVATE KEY/i.test(line)) {
    return "is a private key. Take it out of this file now, and make a new signing key if the file was ever pushed. Here belongs the public one: the line in the key's .pub file";
  }
  const [, type, body] = KEY_LINE.exec(line) ?? [];
  const fields = body === undefined ? undefined : keyFields(body);
  if (type === undefined || fields === undefined || fields[0]?.toString("latin1") !== type) {
    return "is not an SSH public key: it must be the one line in the key's .pub file, such as `ssh-ed25519 AAAA…`";
  }
  if (!(SIGNING_KEY_TYPES as readonly string[]).includes(type)) {
    return `has a kind of key that can't sign releases: make one with \`ssh-keygen -t ed25519\`, or \`ssh-keygen -t ed25519-sk\` for a security key that needs a touch`;
  }
  // An RSA key's fields are its type, its exponent and its modulus, whose first byte may be zero.
  const modulus = type === "ssh-rsa" ? fields[2]?.toString("hex").replace(/^0+/, "") : undefined;
  if (type === "ssh-rsa" && (modulus?.length ?? 0) * 4 < MIN_RSA_BITS) {
    return `is an RSA key of fewer than ${MIN_RSA_BITS} bits, which is too weak to sign releases: make one with \`ssh-keygen -t ed25519\``;
  }
  return undefined;
}

/** `line`'s type and body without its comment, which says nothing that is checked. */
export function signingKeyBody(line: string): string {
  return line.split(" ").slice(0, 2).join(" ");
}

export const SigningKeySchema = z.strictObject({
  /** What `opscrew status` calls it (`laptop`), and what a later plan removes it by. */
  name: z.string().regex(KEY_NAME, {
    message:
      "must be 1 to 40 lower-case letters, digits or hyphens, and begin and end with a letter or digit, such as `laptop`",
  }),
  /** The line in the key's `.pub` file. */
  publicKey: z.string().superRefine((line, ctx) => {
    const message = signingKeyProblem(line);
    if (message !== undefined) ctx.addIssue({ code: "custom", message });
  }),
});
export type SigningKey = z.output<typeof SigningKeySchema>;

export const SignedReleasesSchema = z.strictObject({
  /** Who may release: whoever holds one of these keys can run any code on the app's server. */
  keys: z
    .array(SigningKeySchema)
    .min(1, { message: "must list at least one public key, or leave signedReleases out" })
    .max(20, { message: "supports at most 20 keys" })
    .superRefine((keys, ctx) => {
      const repeats = (of: (key: SigningKey) => string, field: string, message: string) => {
        keys.forEach((key, index) => {
          if (keys.findIndex((other) => of(other) === of(key)) < index) {
            ctx.addIssue({ code: "custom", path: [index, field], message });
          }
        });
      };
      repeats((key) => key.name, "name", "is the name of another key in this list");
      repeats(
        (key) => signingKeyBody(key.publicKey),
        "publicKey",
        "is in this list already, under another name",
      );
    }),
  /** The memory a build on the server may use, in MB; absent: OpsCrew's default for releases. */
  buildMemoryMb: z.int().min(512).max(65536).optional(),
});
export type SignedReleases = z.output<typeof SignedReleasesSchema>;

/** Why `plan`'s server can't pick up signed releases, as messages for `environment.signedReleases`. */
export function signedReleasesRefusals(plan: {
  readonly environment?: { readonly runner?: string | undefined } | undefined;
  readonly cicd: { readonly provider: string };
}): string[] {
  const reasons: string[] = [];
  if (!releasedByUser(plan)) {
    reasons.push(
      'needs environment.runner "none": while a pipeline can reach the server, whoever controls the Git host can get past the check; run `opscrew env set <environment> --runner none --secrets server` first, or end the signed releases with `opscrew release keys --off`',
    );
  }
  const host = cicdHost(plan.cicd.provider);
  if (host?.noReadKey !== undefined) {
    reasons.push(
      `can't be used with a repository on ${host.platform}: ${host.noReadKey}; release with \`opscrew release\` instead and remove signedReleases`,
    );
  }
  return reasons;
}
