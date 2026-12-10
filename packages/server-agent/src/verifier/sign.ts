/**
 * The reference signer of storage links, for tests and the guide's test vector only: an app signs
 * its own links as `docs/guide/signed-links.md` describes.
 */
import { linkMac } from "./verify";

export { signedString } from "./verify";

/**
 * The request URI (path and query) of a link to `path` that expires at `exp` (Unix seconds),
 * signed with the 64-hex `secret` that `kid` names.
 */
export function signLink(input: {
  path: string;
  exp: number;
  kid: string;
  secret: string;
}): string {
  const exp = String(input.exp);
  const sig = linkMac(Buffer.from(input.secret, "hex"), input.path, exp).toString("hex");
  return `${input.path}?exp=${exp}&kid=${input.kid}&sig=${sig}`;
}
