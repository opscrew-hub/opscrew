/**
 * Carrying pins over from the committed copy of a file OpsCrew renders again, so a pin the user or
 * Dependabot updated is not reverted (FR-1222), and a database still on an image an earlier release
 * pinned gets this release's (124).
 */
import { isMap, isScalar, parse, parseDocument } from "yaml";
import { SERVICE_SPECS, serviceSpec, withoutRegistry } from "./catalog";
import { EARLIER_PINS, LINE_PINS } from "./catalog/earlier-pins";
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

/** A service's image as a Compose file names it: its repository without Docker Hub's prefix. */
interface ServicePin extends Pin {
  repo: string;
  /** None for an image the user wrote by its tag only. */
  digest?: string;
}

/** The parts of an image's reference; `undefined` for a text that is none, such as a variable. */
function imageOf(text: string): ServicePin | undefined {
  const match =
    /^([a-z0-9][\w./-]*(?::\d+\/[\w./-]+)?)(?::(\w[\w.-]*))?(?:@(sha256:[0-9a-f]{64}))?$/.exec(
      text,
    );
  if (match === null) return undefined;
  const [, name = "", tag = "latest", digest] = match;
  const repo = name
    .replace(/^(?:(?:index|registry-1)\.)?docker\.io\//, "")
    .replace(/^library\//, "");
  return { repo, tag, text, ...(digest === undefined ? {} : { digest }) };
}

/** The repository in `repo:tag@sha256:…`. */
const repositoryOf = (ref: string) => ref.slice(0, ref.lastIndexOf(":", ref.indexOf("@")));
const digestOf = (ref: string) => ref.slice(ref.indexOf("@") + 1);
/** Whether `list`, which names images as Dependabot does, has `repo`. */
const listed = (list: readonly string[], repo: string) => list.includes(withoutRegistry(repo));

/** The images the catalog's services run, by repository: today's pin and the service's name. */
const SERVICE_IMAGES: ReadonlyMap<string, { ref: string; title: string }> = new Map(
  [
    ...SERVICE_SPECS.map(({ image, title }) => ({ ref: IMAGES[image].ref, title })),
    ...[IMAGES.pgvector, IMAGES.postgis].map(({ ref }) => ({
      ref,
      title: serviceSpec("postgres").title,
    })),
  ].map((image) => [repositoryOf(image.ref), image]),
);

/** The tag of each earlier release's image, by its digest. */
const EARLIER_TAGS: ReadonlyMap<string, string> = new Map(
  EARLIER_PINS.map(({ ref }) => [
    digestOf(ref),
    ref.slice(repositoryOf(ref).length + 1, ref.indexOf("@")),
  ]),
);

/** The PostgreSQL images with an extension: its name, and where its version and PostgreSQL's major are. */
const EXTENSION_IMAGES: Readonly<Record<string, { name: string; tag: RegExp }>> = {
  "pgvector/pgvector": {
    name: "pgvector",
    tag: /^(?<version>[\d.]+)-pg(?<major>\d+)(?<variant>.*)$/,
  },
  "postgis/postgis": {
    name: "PostGIS",
    tag: /^(?<major>\d+)-(?<version>[\d.]+)(?<variant>.*)$/,
  },
};

interface ServiceTag {
  /** The version whose change the data may not survive: PostgreSQL's in an extension's image. */
  major: number;
  numbers: number[];
  variant: string;
}

function serviceTag(repo: string, tag: string): ServiceTag | undefined {
  const pattern = EXTENSION_IMAGES[repo]?.tag;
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

/** What a committed pin's tag says of its version; an earlier release's image has that release's tag. */
const pinVersion = ({ repo, tag, digest }: ServicePin) =>
  serviceTag(repo, EARLIER_TAGS.get(digest ?? "") ?? tag);

/**
 * How strongly the committed pin of a service holds its place against the rendered one of the same
 * repository: 0 not at all, 1 the same image, 2 an image that may be newer, since its tag names no
 * full version or the rendered one's and OpsCrew doesn't know its build, 3 a higher version or another
 * major. The variant (`-alpine`) decides nothing: data doesn't depend on it, and a version does.
 */
function hold(committed: ServicePin, rendered: ServicePin): 0 | 1 | 2 | 3 {
  const { repo, digest } = committed;
  if (digest !== undefined && digest === rendered.digest) return 1;
  // The rendered pin's own tag: an earlier release may have pinned the same image by its line only.
  const [a, b] = [pinVersion(committed), serviceTag(repo, rendered.tag)];
  const earlier = EARLIER_TAGS.has(digest ?? "");
  if (a === undefined || b === undefined) return earlier ? 0 : 2;
  const locked = listed(NO_MAJOR_UPDATES, repo) || listed(EXTENSION_NO_MAJOR_UPDATES, repo);
  if (locked && a.major !== b.major) return 3;
  if (
    listed(NO_MINOR_UPDATES, repo) &&
    a.numbers[1] !== undefined &&
    a.numbers[1] !== b.numbers[1]
  ) {
    return 3;
  }
  if (earlier) return 0;
  if (committed.tag === rendered.tag || namesLineOf(a, b)) return 2;
  return compareNumbers(a.numbers, b.numbers) > 0 ? 3 : 0;
}

/** The image a service gets that has `committed`, where OpsCrew renders `rendered` ({@link hold}). */
export function keptServiceImage(committed: string, rendered: string): string {
  const [was, ours] = [imageOf(committed), imageOf(rendered)];
  if (was === undefined || ours === undefined || was.repo !== ours.repo) return rendered;
  return hold(was, ours) > 0 ? committed : rendered;
}

/** True when both images are of one repository and name the same major version. */
export function sameMajorImage(one: string, other: string): boolean {
  const [a, b] = [imageOf(one), imageOf(other)];
  const major = a === undefined ? undefined : pinVersion(a)?.major;
  return (
    major !== undefined && b !== undefined && a?.repo === b.repo && pinVersion(b)?.major === major
  );
}

/**
 * The pin of a service the committed file lacks: the committed one of its image that holds its place
 * most strongly ({@link hold}), of those the highest version and then the first, or else the rendered
 * one. One of another major counts only when none has the rendered one's: it is another database, or a
 * companion.
 */
function pinByImage(committed: readonly ServicePin[], rendered: ServicePin): string {
  const major = serviceTag(rendered.repo, rendered.tag)?.major;
  const same = committed.filter((pin) => pinVersion(pin)?.major === major);
  let kept: { pin: ServicePin; holds: number } | undefined;
  for (const pin of same.length > 0 ? same : committed) {
    const holds = hold(pin, rendered);
    if (
      holds > (kept?.holds ?? 0) ||
      (kept !== undefined &&
        holds === kept.holds &&
        compareNumbers(pinVersion(pin)?.numbers ?? [], pinVersion(kept.pin)?.numbers ?? []) > 0)
    ) {
      kept = { pin, holds };
    }
  }
  return kept?.pin.text ?? rendered.text;
}

/** A service in the text of a Compose file or stack: where it is, and its image. */
interface ServiceBlock {
  name: string;
  start: number;
  end: number;
  image?: string;
}

/** The services of a Compose file or stack; none for any other text. */
function serviceBlocks(text: string): ServiceBlock[] {
  if (!/^["']?services["']?\s*:|^\s*\{/m.test(text)) return [];
  const doc = parseDocument(text, { logLevel: "silent" });
  const services = doc.errors.length > 0 || !isMap(doc.contents) ? undefined : doc.get("services");
  if (!isMap(services)) return [];
  return services.items.flatMap(({ key, value }) => {
    if (!isScalar(key) || !isMap(value) || !key.range || !value.range) return [];
    const image = value.get("image");
    return [
      {
        name: String(key.value),
        start: key.range[0],
        end: value.range[2],
        ...(typeof image === "string" ? { image } : {}),
      },
    ];
  });
}

/** The service whose data a one-time or scheduled job beside it works on, by the job's name. */
function jobsService(name: string): string | undefined {
  const match = /^(?:snapshot|drill)-(.+)$|^(.+)-init$/.exec(name);
  return match?.[1] ?? match?.[2];
}

/**
 * `text`, a stack or a stage of it, with the image in `images` for each service there and its jobs, in
 * place of the one in `ours`, both by the service's name.
 */
export function withServiceImages(
  text: string,
  ours: Readonly<Record<string, string>>,
  images: Readonly<Record<string, string>>,
): string {
  let [sent, at] = ["", 0];
  for (const { name, start, end } of serviceBlocks(text)) {
    const owner = ours[name] === undefined ? (jobsService(name) ?? name) : name;
    const [from, to] = [ours[owner], images[owner]];
    if (from === undefined || to === undefined) continue;
    sent += text.slice(at, start) + text.slice(start, end).replaceAll(from, () => to);
    at = end;
  }
  return sent + text.slice(at);
}

/**
 * `rendered` with each image (`repo:tag@sha256:…`) and action (`owner/name@<commit> # <tag>`) pin
 * replaced by the committed one when that has a higher tag of the same variant, or the same tag
 * (its digest or commit wins). An older or incomparable committed pin gives way to the rendered
 * one, except for the images Dependabot keeps on their major ({@link NO_MAJOR_UPDATES}): their
 * committed major version stays, so a new OpsCrew pin never moves Postgres from 17 to 18, and
 * those it keeps on their minor too ({@link NO_MINOR_UPDATES}: Meilisearch) keep their minor.
 *
 * The image of a catalog service (124) is the committed one of the service of that name, and a job's the
 * one of the service it works for, so two databases of one image never get each other's. Only a service
 * the committed text lacks, and a text that is no Compose file, look for it by the image. In this order:
 * - the rendered digest under any tag: the committed pin stays, so nothing restarts for a text;
 * - another major, or release line, than the rendered one's where that is the user's choice: it stays
 *   (PostgreSQL's major counts for pgvector and PostGIS);
 * - a digest an earlier release pinned ({@link EARLIER_PINS}): the rendered pin;
 * - a tag that names no full version, or the rendered one's, with another digest or none: the committed
 *   pin stays, since it may be the newer one (Dependabot refreshes such a tag);
 * - else the higher version, whatever the variant.
 * Such an image stays as the user wrote it, also without a digest or with Docker Hub's prefix.
 */
export function keepNewerPins(committed: string, rendered: string): string {
  const images = pinsOf(committed, IMAGE_PIN, 2);
  const actions = pinsOf(committed, ACTION_PIN, 3);
  const blocks = serviceBlocks(rendered);
  const theirs = new Map(
    (blocks.length > 0 ? serviceBlocks(committed) : []).map(({ name, image }) => [name, image]),
  );
  const all = [
    ...[...committed.matchAll(IMAGE_PIN)].map(([text]) => text),
    ...[...theirs.values()].filter((image) => image !== undefined),
  ].flatMap((text) => imageOf(text) ?? []);
  const running = blocks.length > 0 ? serviceImagesOf(rendered) : {};
  /** The committed service whose image the one at `offset` is; `undefined` when the text has none. */
  const serviceAt = (offset: number) => {
    const name = blocks.find(({ start, end }) => offset >= start && offset < end)?.name;
    if (name === undefined) return undefined;
    const of = running[name] === undefined ? jobsService(name) : undefined;
    return [of, name].find((each) => each !== undefined && theirs.has(each));
  };
  return rendered
    .replace(IMAGE_PIN, (text, repo: string, tag: string, _digest: string, offset: number) => {
      const pin = imageOf(text);
      if (pin === undefined || !SERVICE_IMAGES.has(pin.repo)) {
        return newer(images.get(keyOf(repo, tag)), { tag, text }, listed(NO_MAJOR_UPDATES, repo));
      }
      const service = serviceAt(offset);
      return service === undefined
        ? pinByImage(
            all.filter((each) => each.repo === pin.repo),
            pin,
          )
        : keptServiceImage(theirs.get(service) ?? "", text);
    })
    .replace(ACTION_PIN, (text, action: string, _commit: string, tag: string) =>
      newer(actions.get(keyOf(action, tag)), { tag, text }),
    );
}

/** A catalog service whose image changes, in a Compose file or on a Swarm. */
export interface MovedServiceImage {
  service: string;
  /** What it runs: `PostgreSQL`. */
  title: string;
  /**
   * The version inside, before and after: `17.11`, or `17.12 with pgvector 0.8.7`. The tags when only
   * the variant differs, and the image itself before when it was another one than OpsCrew's.
   */
  from: string;
  to: string;
  /** The extension whose own version changes too. */
  extension?: string;
}

/** A catalog service kept on an image OpsCrew doesn't know, whose tag names no full version. */
export interface KeptServiceImage {
  service: string;
  title: string;
  image: string;
  /** This release's image, and the version inside. */
  ours: string;
  version: string;
}

export interface ServiceImageChanges {
  moved: MovedServiceImage[];
  kept: KeptServiceImage[];
}

const INSIDE: ReadonlyMap<string, string> = new Map(
  [...EARLIER_PINS, ...LINE_PINS].map(({ ref, version: inside }) => [digestOf(ref), inside]),
);

/** The version inside a service's image: from OpsCrew's lists, or else what its tag says. */
function versionInside({ repo, tag, digest }: ServicePin): string {
  const inside = INSIDE.get(digest ?? "");
  const extension = EXTENSION_IMAGES[repo];
  const parsed = serviceTag(repo, tag);
  if (parsed === undefined) return inside ?? tag;
  const own = parsed.numbers.join(".");
  return extension === undefined
    ? (inside ?? version(tag)?.numbers.join(".") ?? tag)
    : `${inside ?? parsed.major} with ${extension.name} ${own}`;
}

/**
 * The image of each service that keeps running in `text`, a Compose file or a Swarm stack; empty for
 * any other text. The jobs beside a database can have its image too, and don't count: the one-time ones
 * (a setup, a snapshot) and the scheduled ones, which run a script of their own as root.
 */
export function serviceImagesOf(text: string): Record<string, string> {
  let services: unknown;
  try {
    services = (parse(text) as { services?: unknown } | null)?.services;
  } catch {
    return {};
  }
  if (typeof services !== "object" || services === null) return {};
  const images: Record<string, string> = {};
  for (const [name, service] of Object.entries(
    services as Record<
      string,
      {
        image?: unknown;
        restart?: unknown;
        user?: unknown;
        entrypoint?: unknown;
        deploy?: { restart_policy?: { condition?: unknown } };
      } | null
    >,
  )) {
    if (typeof service?.image !== "string") continue;
    const again = service.deploy?.restart_policy?.condition ?? "any";
    const job = service.user === "0:0" && service.entrypoint !== undefined;
    if (service.restart === "no" || again !== "any" || job) continue;
    images[name] = service.image;
  }
  return images;
}

/**
 * What happens to the catalog services' images between `before` and `after`, each by service name
 * ({@link serviceImagesOf}): every one that moves to another image, whatever it had, and the ones that
 * stay on an image OpsCrew doesn't know where it pins a full version ({@link keepNewerPins}).
 */
export function serviceImageChanges(
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
): ServiceImageChanges {
  const changes: ServiceImageChanges = { moved: [], kept: [] };
  for (const [service, image] of Object.entries(after)) {
    const [earlier, now] = [before[service], imageOf(image)];
    const known = now === undefined ? undefined : SERVICE_IMAGES.get(now.repo);
    if (earlier === undefined || now === undefined || known === undefined) continue;
    const was = imageOf(earlier);
    if (earlier !== image) {
      // Another text of the same image.
      if (was?.digest !== undefined && was.digest === now.digest) continue;
      const same = was !== undefined && SERVICE_IMAGES.get(was.repo)?.title === known.title;
      const versions = {
        from: same ? versionInside(was) : (earlier.split("@")[0] as string),
        to: versionInside(now),
      };
      const tags = same && versions.from === versions.to && was.tag !== now.tag;
      const extension = EXTENSION_IMAGES[now.repo]?.name;
      const [a, b] = [
        was?.repo === now.repo ? serviceTag(now.repo, was.tag) : undefined,
        serviceTag(now.repo, now.tag),
      ];
      changes.moved.push({
        service,
        title: known.title,
        ...(tags ? { from: was.tag, to: now.tag } : versions),
        ...(extension !== undefined &&
        a !== undefined &&
        compareNumbers(a.numbers, b?.numbers ?? []) !== 0
          ? { extension }
          : {}),
      });
      continue;
    }
    const ours = imageOf(known.ref) as ServicePin;
    if (now.tag !== ours.tag && hold(now, ours) === 2) {
      changes.kept.push({
        service,
        title: known.title,
        image,
        ours: known.ref,
        version: versionInside(ours),
      });
    }
  }
  return changes;
}
