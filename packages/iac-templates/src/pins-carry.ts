/**
 * Carrying pins over from the committed copy of a file OpsCrew renders again, so a pin the user or
 * Dependabot updated is not reverted (FR-1222), and a database still on an image an earlier release
 * pinned gets this release's (124).
 */
import { SERVICE_SPECS } from "./catalog";
import { EARLIER_PINS } from "./catalog/earlier-pins";
import { EXTENSION_NO_MAJOR_UPDATES, NO_MAJOR_UPDATES, NO_MINOR_UPDATES } from "./dependabot";
import { IMAGES } from "./pins";

/** `repo:tag@sha256:<hex>`, on any registry. */
export const IMAGE_PIN =
  /(?<![\w./:@-])([a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*):(\w[\w.-]*)@(sha256:[0-9a-f]{64})/g;
/** `owner/name[/path]@<commit> # <tag>`, the form OpsCrew and Dependabot write. */
const ACTION_PIN = /(?<![\w./-])([\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@([0-9a-f]{40}) # (\S+)/g;

interface Pin {
  tag: string;
  text: string;
}

/** A tag's version numbers and the rest (`24-alpine` → [24] and `-alpine`). */
function version(tag: string): { numbers: number[]; variant: string } | undefined {
  const match = /^v?(\d+(?:\.\d+)*)(.*)$/.exec(tag);
  if (!match) return undefined;
  return { numbers: (match[1] as string).split(".").map(Number), variant: match[2] as string };
}

/** Positive when `a` is the higher version; a missing number is 0. */
function compareNumbers(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Positive when tag `a` is a higher version than `b` of the same variant; undefined if not comparable. */
function compareTags(a: string, b: string): number | undefined {
  const [va, vb] = [version(a), version(b)];
  if (va === undefined || vb === undefined || va.variant !== vb.variant) return undefined;
  return compareNumbers(va.numbers, vb.numbers);
}

/**
 * What a pin is matched by: the image or action and the tag's variant (`node -alpine`), or the
 * whole tag when it has no version (`node:latest`), so variants never hide each other.
 */
function keyOf(name: string, tag: string): string {
  const variant = version(tag)?.variant;
  return variant === undefined ? `${name}:${tag}` : `${name} ${variant}`;
}

/** The highest pin per image or action and variant in `text`; `tagGroup` is the tag's group. */
function pinsOf(text: string, pattern: RegExp, tagGroup: number): Map<string, Pin> {
  const pins = new Map<string, Pin>();
  for (const match of text.matchAll(pattern)) {
    const pin = { tag: match[tagGroup] as string, text: match[0] };
    const key = keyOf(match[1] as string, pin.tag);
    const known = pins.get(key);
    if (known === undefined || (compareTags(pin.tag, known.tag) ?? 0) > 0) pins.set(key, pin);
  }
  return pins;
}

/**
 * The committed pin when its tag is higher, or the same tag (keeping its digest or commit), or,
 * with `keepMajor`, another major version.
 */
function newer(committed: Pin | undefined, rendered: Pin, keepMajor = false): string {
  if (committed === undefined) return rendered.text;
  if (committed.tag === rendered.tag) return committed.text;
  const [a, b] = [version(committed.tag)?.numbers, version(rendered.tag)?.numbers];
  if (keepMajor && a?.[0] !== b?.[0]) return committed.text;
  return (compareTags(committed.tag, rendered.tag) ?? 0) > 0 ? committed.text : rendered.text;
}

/** The repository in `repo:tag@sha256:…`. */
const repositoryOf = (ref: string) => ref.slice(0, ref.lastIndexOf(":", ref.indexOf("@")));
const digestOf = (ref: string) => ref.slice(ref.indexOf("@") + 1);

/** The repositories of the images the catalog's services run. */
const SERVICE_IMAGES: ReadonlySet<string> = new Set(
  [...SERVICE_SPECS.map(({ image }) => IMAGES[image]), IMAGES.pgvector, IMAGES.postgis].map(
    ({ ref }) => repositoryOf(ref),
  ),
);

const EARLIER_DIGESTS: ReadonlySet<string> = new Set(EARLIER_PINS.map(({ ref }) => digestOf(ref)));

/** PostgreSQL's major version in the tag of an image with an extension, whose own version is beside it. */
const EXTENSION_TAGS: Readonly<Record<string, RegExp>> = {
  "pgvector/pgvector": /^(?<version>[\d.]+)-pg(?<major>\d+)(?<variant>.*)$/,
  "postgis/postgis": /^(?<major>\d+)-(?<version>[\d.]+)(?<variant>.*)$/,
};

interface ServiceTag {
  /** The version whose change the data may not survive: PostgreSQL's in an extension's image. */
  major: number;
  numbers: number[];
  variant: string;
}

function serviceTag(repo: string, tag: string): ServiceTag | undefined {
  const pattern = EXTENSION_TAGS[repo];
  if (pattern === undefined) {
    const parsed = version(tag);
    return parsed && { major: parsed.numbers[0] as number, ...parsed };
  }
  const { version: own, major, variant } = pattern.exec(tag)?.groups ?? {};
  if (own === undefined || major === undefined || variant === undefined) return undefined;
  return { major: Number(major), numbers: own.split(".").map(Number), variant };
}

/** True when `tag` names only the release line of `full` (`17` of `17.12`). */
function namesLineOf(tag: ServiceTag, full: ServiceTag): boolean {
  return (
    tag.numbers.length < full.numbers.length && tag.numbers.every((n, i) => n === full.numbers[i])
  );
}

/**
 * How strongly the committed pin of a service holds its place against the rendered one: 0 not at all,
 * 1 the same image, 2 an image OpsCrew doesn't know, which may be newer, 3 a higher version or another
 * major.
 */
function hold(repo: string, committed: Pin, rendered: Pin): 0 | 1 | 2 | 3 {
  const digest = digestOf(committed.text);
  if (digest === digestOf(rendered.text)) return 1;
  const [a, b] = [serviceTag(repo, committed.tag), serviceTag(repo, rendered.tag)];
  if (a === undefined || b === undefined) return committed.tag === rendered.tag ? 2 : 0;
  if (a.variant !== b.variant) return 0;
  const locked = NO_MAJOR_UPDATES.includes(repo) || EXTENSION_NO_MAJOR_UPDATES.includes(repo);
  if (locked && a.major !== b.major) return 3;
  if (NO_MINOR_UPDATES.includes(repo) && a.numbers[1] !== b.numbers[1]) return 3;
  if (EARLIER_DIGESTS.has(digest)) return 0;
  if (committed.tag === rendered.tag || namesLineOf(a, b)) return 2;
  return compareNumbers(a.numbers, b.numbers) > 0 ? 3 : 0;
}

/**
 * The pin of a service's image: the committed one that holds its place most strongly ({@link hold}),
 * of those the highest version and then the first, or else the rendered one.
 */
function servicePin(repo: string, committed: readonly Pin[], rendered: Pin): string {
  let kept: { pin: Pin; holds: number } | undefined;
  for (const pin of committed) {
    const holds = hold(repo, pin, rendered);
    if (
      holds > (kept?.holds ?? 0) ||
      (kept !== undefined &&
        holds === kept.holds &&
        compareNumbers(
          serviceTag(repo, pin.tag)?.numbers ?? [],
          serviceTag(repo, kept.pin.tag)?.numbers ?? [],
        ) > 0)
    ) {
      kept = { pin, holds };
    }
  }
  return kept?.pin.text ?? rendered.text;
}

/**
 * `rendered` with each image (`repo:tag@sha256:…`) and action (`owner/name@<commit> # <tag>`) pin
 * replaced by the committed one when that has a higher tag of the same variant, or the same tag
 * (its digest or commit wins). An older or incomparable committed pin gives way to the rendered
 * one, except for the images Dependabot keeps on their major ({@link NO_MAJOR_UPDATES}): their
 * committed major version stays, so a new OpsCrew pin never moves Postgres from 17 to 18, and
 * those it keeps on their minor too ({@link NO_MINOR_UPDATES}: Meilisearch) keep their minor.
 *
 * The image of a catalog service (124) is also compared by its digest. In this order:
 * - the rendered digest under any tag: the committed pin stays, so nothing restarts for a text;
 * - a digest an earlier release pinned ({@link EARLIER_PINS}), of the same major: the rendered pin;
 * - a tag that names only the rendered one's release line, with another digest: the committed pin
 *   stays, since it may be the newer one (Dependabot refreshes such a tag);
 * - everything else as above, by PostgreSQL's major for pgvector and PostGIS.
 */
export function keepNewerPins(committed: string, rendered: string): string {
  const images = pinsOf(committed, IMAGE_PIN, 2);
  const actions = pinsOf(committed, ACTION_PIN, 3);
  const all = [...committed.matchAll(IMAGE_PIN)].map(([text, repo, tag]) => ({
    repo,
    tag: tag as string,
    text,
  }));
  return rendered
    .replace(IMAGE_PIN, (text, repo: string, tag: string) =>
      SERVICE_IMAGES.has(repo)
        ? servicePin(
            repo,
            all.filter((pin) => pin.repo === repo),
            { tag, text },
          )
        : newer(images.get(keyOf(repo, tag)), { tag, text }, NO_MAJOR_UPDATES.includes(repo)),
    )
    .replace(ACTION_PIN, (text, action: string, _commit: string, tag: string) =>
      newer(actions.get(keyOf(action, tag)), { tag, text }),
    );
}
