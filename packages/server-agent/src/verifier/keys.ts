/**
 * The verifier's keys file (FR-7622): one or two lines `<kid> <secret>` or
 * `<kid> <secret> <until>`, re-read when it changes, with no restart.
 */
import type { LinkKey, LinkKeys } from "./verify";

/**
 * Where the verifier reads its keys inside its container. The Compose file mounts the server's
 * `keys/` folder here read-only: a folder, not the file, since the file is replaced by a rename,
 * which a single-file bind mount would never show.
 */
export const VERIFIER_KEYS_DIR = "/etc/opscrew/keys";
/** The keys file in the container (`keys/links.keys` on the server). */
export const KEYS_FILE = `${VERIFIER_KEYS_DIR}/links.keys`;

/** How often, at most, the file is checked for a change. */
const CHECK_MS = 1000;

const LINE = /^([a-z0-9]{1,8}) ([0-9a-f]{64})(?: ([0-9]{1,12}))?$/;

/** The keys in `text`, or `undefined` when the file is empty or malformed (every link refused). */
export function parseKeys(text: string): LinkKeys | undefined {
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  if (lines.length > 2) return undefined;
  const keys = new Map<string, LinkKey>();
  for (const line of lines) {
    const match = LINE.exec(line);
    if (!match) return undefined;
    const [, kid = "", secret = "", until] = match;
    if (keys.has(kid)) return undefined;
    keys.set(kid, {
      secret: Buffer.from(secret, "hex"),
      ...(until !== undefined && { until: Number(until) }),
    });
  }
  return keys;
}

/** The file system calls the key store makes. */
export interface KeysFs {
  stat(path: string): Promise<{ mtimeMs: number; size: number; ino: number }>;
  readFile(path: string): Promise<string>;
}

/**
 * The current keys: checks the file at most once a second (`now` in milliseconds) and reads it
 * again when its mtime, size or inode changed. `undefined` while it is missing or malformed.
 */
export function keyStore(input: {
  path: string;
  fs: KeysFs;
  now: () => number;
}): () => Promise<LinkKeys | undefined> {
  let keys: LinkKeys | undefined;
  let seen: string | undefined;
  let checkedAt: number | undefined;
  let pending: Promise<LinkKeys | undefined> | undefined;

  const refresh = async (): Promise<LinkKeys | undefined> => {
    try {
      const found = await input.fs.stat(input.path);
      const mark = `${found.mtimeMs}:${found.size}:${found.ino}`;
      if (mark !== seen) {
        keys = parseKeys(await input.fs.readFile(input.path));
        seen = mark;
      }
    } catch {
      keys = undefined;
      seen = undefined;
    }
    return keys;
  };

  return () => {
    if (pending) return pending;
    const now = input.now();
    if (checkedAt !== undefined && now - checkedAt < CHECK_MS) return Promise.resolve(keys);
    checkedAt = now;
    pending = refresh().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
