/**
 * Pure helpers of `scripts/outdated-pins.mjs`: finding pins in the source and choosing the newer
 * version of one. Tested in `src/outdated-pins.test.ts`; nothing here touches the network.
 *
 * Uses only erasable TypeScript syntax and no workspace imports, so plain `node` runs the script.
 */

/** An image or action pinned in the source, with every file that names it. */
export interface SourcePin {
  kind: "image" | "action";
  /** The image's repository, or the action's GitHub repository. */
  repo: string;
  tag: string;
  /** The hex digest of an image, the commit of an action. */
  pinned: string;
  files: string[];
}

const IMAGE = /["'`]([a-z0-9][\w./-]*):([\w][\w.-]*)@sha256:([0-9a-f]{64})["'`]/g;
const ACTION = /["'`]([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@([0-9a-f]{40}) # (\S+)["'`]/g;

/** Every image pinned by digest and action pinned by commit in `files`, each once. */
export function pinsInSource(files: readonly { path: string; text: string }[]): SourcePin[] {
  const pins = new Map<string, SourcePin>();
  const add = (pin: Omit<SourcePin, "files">, path: string) => {
    const key = `${pin.kind} ${pin.repo} ${pin.tag} ${pin.pinned}`;
    const known = pins.get(key) ?? { ...pin, files: [] };
    if (!known.files.includes(path)) known.files.push(path);
    pins.set(key, known);
  };
  for (const { path, text } of files) {
    for (const [, repo = "", tag = "", pinned = ""] of text.matchAll(IMAGE)) {
      add({ kind: "image", repo, tag, pinned }, path);
    }
    for (const [, repo = "", pinned = "", tag = ""] of text.matchAll(ACTION)) {
      add({ kind: "action", repo, tag, pinned }, path);
    }
  }
  return [...pins.values()];
}

/**
 * `fetch` that gives up on an answer after `ms`, so one silent registry can't hold the list back.
 * An error names the address and not the caller's code.
 */
export function withTimeout(send: typeof fetch, ms: number): typeof fetch {
  return async (input, init) => {
    try {
      return await send(input, { ...init, signal: AbortSignal.timeout(ms) });
    } catch (error) {
      const url = new URL(input instanceof Request ? input.url : input);
      const reason =
        error instanceof Error && error.name === "TimeoutError"
          ? `did not answer within ${ms / 1000} seconds`
          : `could not be reached (${error instanceof Error ? error.message : error})`;
      throw new Error(`${url.host}${url.pathname} ${reason}.`);
    }
  };
}

/**
 * The numbers of a version, and the text around them: `v1.2-alpine` is `v#2-alpine`, [[1, 2]]. With
 * `anyLength`, its first version may have any count of numbers (`#-alpine`).
 */
function shape(version: string, anyLength: boolean): { text: string; numbers: number[][] } {
  const numbers: number[][] = [];
  const text = version.replace(/\d+(?:\.\d+)*/g, (match) => {
    numbers.push(match.split(".").map(Number));
    return anyLength && numbers.length === 1 ? "#" : `#${match.split(".").length}`;
  });
  return { text, numbers };
}

/** Negative when `a` is the older; both have the same shape. A missing number is 0. */
function compare(a: number[][], b: number[][]): number {
  for (const [i, x] of a.entries()) {
    const y = b[i] ?? [];
    for (let j = 0; j < Math.max(x.length, y.length); j++) {
      const difference = (x[j] ?? 0) - (y[j] ?? 0);
      if (difference !== 0) return difference;
    }
  }
  return 0;
}

/**
 * Whether `next` is a patch release of `now`: in every number of three parts or more only the last
 * may differ, a date (`20261218`) may differ, and anything shorter names a line and stays. With
 * `line`, that many numbers of the first version name its line.
 */
function sameLine(now: number[][], next: number[][], line?: number): boolean {
  return now.every((parts, i) => {
    const other = next[i] ?? [];
    if (parts.length === 1 && String(parts[0]).length === 8) return true;
    const short = parts.length >= 3 ? parts.length - 1 : parts.length;
    const fixed = i === 0 && line !== undefined && parts.length > line ? line : short;
    return parts.slice(0, fixed).every((part, j) => part === other[j]);
  });
}

/**
 * The newest patch release of `current`'s line in `versions`, and the newest of all, each only when
 * newer. A version of another shape (another variant, a release candidate) is left out. `line` is how
 * many numbers name the release line, for a service whose versions have not always three.
 */
export function newerVersions(
  current: string,
  versions: readonly string[],
  line?: number,
): { patch?: string; newest?: string } {
  const now = shape(current, line !== undefined);
  const newer = versions
    .map((version) => ({ version, ...shape(version, line !== undefined) }))
    .filter((v) => v.text === now.text && compare(v.numbers, now.numbers) > 0)
    .sort((a, b) => compare(a.numbers, b.numbers));
  const patch = newer.filter((v) => sameLine(now.numbers, v.numbers, line)).at(-1)?.version;
  const newest = newer.at(-1)?.version;
  return {
    ...(patch === undefined ? {} : { patch }),
    ...(newest === undefined || newest === patch ? {} : { newest }),
  };
}
