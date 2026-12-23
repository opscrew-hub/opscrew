/**
 * The one check that keeps the files a shared server's setup carries between projects (feature
 * 095: the server's facts, a join request) out of the repository folder, where they could be
 * committed.
 */
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * True when `file` (a relative one taken from `root`) is outside the repository folder `root`:
 * neither that folder itself nor anything inside it.
 */
export function isOutsideRepository(root: string, file: string): boolean {
  const rel = relative(resolve(root), resolve(root, file));
  return rel !== "" && (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}
