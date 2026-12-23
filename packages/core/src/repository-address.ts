/**
 * The `https://` address of a repository on a Git host other than GitHub, as OpsCrew names it in a
 * server's records, a join request and a host plan. It has one spelling: names of letters, digits,
 * dots, dashes and underscores as they are; a space and letters outside ASCII, which Azure DevOps
 * allows in names, percent-encoded as UTF-8 in upper-case hex.
 */

/** An address's most characters. */
const MAX_ADDRESS_LENGTH = 2048;

/** `https://`, a host in lower case, perhaps a port, and a path of two names or more. */
const ADDRESS_PATTERN =
  /^https:\/\/[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?((?:\/[^/]+){2,21})$/;

/** A name with nothing to escape. */
const PLAIN_NAME_PATTERN = /^[A-Za-z0-9._-]{1,255}$/;

/** A name's text once decoded: letters of any script with their marks, digits and `. _ -` or spaces inside. */
const DECODED_NAME_PATTERN = /^(?! )[A-Za-z0-9._ \p{L}\p{M}-]{1,255}(?<! )$/u;

/** `name` decoded, or undefined when it isn't percent-encoded UTF-8. */
function decodedName(name: string): string | undefined {
  try {
    return decodeURIComponent(name);
  } catch {
    return undefined;
  }
}

/** True for one name of the path in its one spelling. */
function isRepositoryPathName(name: string): boolean {
  if (name === "." || name === "..") return false;
  if (PLAIN_NAME_PATTERN.test(name)) return true;
  const text = decodedName(name);
  return text !== undefined && DECODED_NAME_PATTERN.test(text) && encodeURIComponent(text) === name;
}

/**
 * True for a repository's `https://` address in its one spelling: no user, password, query or
 * fragment, no other escape than a space's and those of letters, and nothing a shell reads as more
 * than text. Where `%` has a meaning of its own (a `printf` format, a systemd unit), the address
 * must be an argument or a value there, never the format.
 */
export function isRepositoryAddress(address: string): boolean {
  if (address.length > MAX_ADDRESS_LENGTH) return false;
  const names = ADDRESS_PATTERN.exec(address)?.[1]?.slice(1).split("/");
  return names?.every(isRepositoryPathName) ?? false;
}

/**
 * The address of the repository `path` (its names decoded, `/` between them) on `host`, each name
 * escaped once. Check it with {@link isRepositoryAddress}: a name may hold what no address may.
 */
export function repositoryAddress(host: string, path: string): string {
  return `https://${host}/${path.split("/").map(encodeURIComponent).join("/")}`;
}
