import { cleanRepoPath, type DeployPlan } from "@opscrew/plan-schema";
import { buildReads } from "./build";
import { encryptedBuildReads } from "./encrypted-env";

/**
 * One rule of what an app's image reads. A changed repository path is decided by the last rule
 * whose expression matches it; a path no rule matches is not read.
 */
export interface IgnoreRule {
  /**
   * A POSIX extended regular expression over a repository path, anchored at both ends, written
   * for awk to read as data (a dynamic regular expression, with no string escapes processed).
   */
  re: string;
  /** True when a path it matches is left out of the image; false when the image reads it. */
  exclude: boolean;
}

/** The build's ignore file as the render reads it from the repository: its text, or none there. */
export type BuildIgnore = { path: string; text: string } | { path: string; absent: true };

/** Go's `strings.TrimSpace`: `unicode.IsSpace` at either end (not the BOM, unlike `trim()`). */
const GO_SPACE_CLASS = "[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]";
const GO_SPACE = new RegExp(`^${GO_SPACE_CLASS}+|${GO_SPACE_CLASS}+$`, "g");
const trimSpace = (text: string) => text.replace(GO_SPACE, "");

/** Go's `filepath.Clean` on Linux. */
function clean(path: string): string {
  const rooted = path.startsWith("/");
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") out.push(part);
    else if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
    else if (!rooted) out.push("..");
  }
  const joined = out.join("/");
  return rooted ? `/${joined}` : joined || ".";
}

/** `text` matched literally by a POSIX ERE that awk reads as data. */
function literal(text: string): string {
  return text.replace(/[.+(){}|$*?[\]]/g, "[$&]").replace(/[\\^]/g, "\\$&");
}

/**
 * The patterns of an ignore file as BuildKit gets them: `ignorefile.ReadAll` (a BOM dropped, a
 * `#` in column 1 a comment, each line trimmed, a `!` exception, `filepath.Clean`, one leading
 * `/` dropped) and then `patternmatcher.New` (trimmed and cleaned again, the `!` split off).
 * Undefined for a lone `!`, which fails the build.
 */
function patterns(text: string): { pattern: string; exception: boolean }[] | undefined {
  const out: { pattern: string; exception: boolean }[] = [];
  for (const line of (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split("\n")) {
    if (line.startsWith("#")) continue;
    let read = trimSpace(line);
    if (read === "") continue;
    const invert = read.startsWith("!");
    if (invert) read = trimSpace(read.slice(1));
    if (read.length > 0) {
      read = clean(read);
      if (read.length > 1 && read.startsWith("/")) read = read.slice(1);
    }
    const trimmed = trimSpace(invert ? `!${read}` : read);
    if (trimmed === "") continue;
    const pattern = clean(trimmed);
    if (pattern === "!") return undefined;
    out.push(
      pattern.startsWith("!")
        ? { pattern: pattern.slice(1), exception: true }
        : { pattern, exception: false },
    );
  }
  return out;
}

const sameKind = (lo: string, hi: string) =>
  [/[0-9]/, /[a-z]/, /[A-Z]/].some((kind) => kind.test(lo) && kind.test(hi));

/**
 * The class that starts after the `[` at `chars[start - 1]`, when it is a simple one that Go's
 * `filepath.Match` accepts and Go's regular expressions and POSIX ERE read alike: an optional
 * `^`, then letters, digits, `_`, `.` and ranges between two digits or two letters of one case.
 */
function charClass(chars: string[], start: number): { re: string; next: number } | undefined {
  const end = chars.indexOf("]", start);
  if (end < 0) return undefined;
  const negate = chars[start] === "^";
  const body = chars.slice(negate ? start + 1 : start, end);
  if (body.length === 0) return undefined;
  for (let k = 0; k < body.length; k++) {
    const lo = body[k] as string;
    if (body[k + 1] === "-") {
      const hi = body[k + 2];
      if (hi === undefined || !sameKind(lo, hi) || lo > hi) return undefined;
      k += 2;
    } else if (!/^[A-Za-z0-9_.]$/.test(lo)) return undefined;
  }
  return { re: `[${negate ? "^" : ""}${body.join("")}]`, next: end + 1 };
}

/**
 * A cleaned pattern as a POSIX ERE body with patternmatcher's meaning (`Pattern.compile` and
 * `Pattern.match`): an exact, prefix (`foo/**`) or suffix (`**` then `/foo`) match for a pattern
 * with no other wildcard, else its regular expression (`*` and `?` within one folder, `**`
 * across folders). Undefined for what doesn't translate exactly: a `\` escape, a `]` or `^`
 * outside a class, and a class {@link charClass} doesn't take; and for a control character or a
 * line or paragraph separator (U+0085, U+2028, U+2029), which would break the workflow's YAML or
 * end a line of the rules file.
 */
function translate(pattern: string): string | undefined {
  if (/[\p{Cc}\u2028\u2029]/u.test(pattern)) return undefined;
  const chars = [...pattern];
  let re = "";
  let type: "exact" | "prefix" | "suffix" | "regexp" = "exact";
  for (let i = 0, step = 0; i < chars.length; step++) {
    const ch = chars[i++];
    if (ch === "*" && chars[i] === "*") {
      i++;
      if (chars[i] === "/") i++;
      if (i < chars.length) {
        re += "(.*/)?";
        type = "regexp";
      } else if (type === "exact") type = "prefix";
      else {
        re += ".*";
        type = "regexp";
      }
      if (step === 0) type = "suffix";
    } else if (ch === "*" || ch === "?") {
      re += ch === "*" ? "[^/]*" : "[^/]";
      type = "regexp";
    } else if (ch === "[") {
      const cls = charClass(chars, i);
      if (cls === undefined) return undefined;
      re += cls.re;
      i = cls.next;
      type = "regexp";
    } else if (ch === "\\" || ch === "]" || ch === "^") return undefined;
    else re += literal(ch as string);
  }
  if (type === "exact") return literal(pattern);
  if (type === "prefix") return `${literal(pattern.slice(0, -2))}.*`;
  if (type === "regexp") return re;
  const suffix = pattern.slice(2);
  return suffix.startsWith("/") ? `(.*/)?${literal(suffix.slice(1))}` : `.*${literal(suffix)}`;
}

/**
 * The rules of a `.dockerignore` file's `text` for a build context at the repository path
 * `context` (clean, `.` for the root), in the file's order, by Docker's rules: each pattern is
 * relative to the context, an exception (`!`) brings back what an earlier pattern left out, and a
 * pattern also covers every path below a folder it matches (`MatchesOrParentMatches`).
 * Undefined when any line can't be translated exactly, so the caller assumes the image reads all.
 */
export function dockerIgnoreRules(text: string, context: string): IgnoreRule[] | undefined {
  const lines = patterns(text);
  if (lines === undefined) return undefined;
  const prefix = context === "." ? "" : `${literal(context)}/`;
  const rules: IgnoreRule[] = [];
  for (const { pattern, exception } of lines) {
    const body = translate(pattern);
    if (body === undefined) return undefined;
    rules.push({ re: `^${prefix}(${body})(/.*)?$`, exclude: !exception });
  }
  return rules;
}

/**
 * What the image of `plan`'s app reads (FR-7710): every path in the build context
 * (`app.buildContext`), less what `ignore` leaves out, plus the build's own reads
 * ({@link buildReads}: the Dockerfile of a build from one, the ignore file itself and the
 * Dockerfile's own ignore file, and the encrypted file with its secrets), which the builder always
 * gets. Buildpacks, Railpack with a
 * `railpack.json` in the context (`railpack`), an ignore file not read (`undefined`) or one the
 * matcher can't translate give the whole context.
 */
export function imageRules(
  plan: DeployPlan,
  ignore: BuildIgnore | undefined,
  railpack: boolean,
): IgnoreRule[] {
  const context = cleanRepoPath(plan.app.buildContext);
  const all = { re: context === "." ? "^.*$" : `^${literal(context)}/.*$`, exclude: false };
  const builder = plan.app.build?.builder;
  const own = (paths: readonly string[]) =>
    paths.map((path) => ({ re: `^${literal(cleanRepoPath(path))}$`, exclude: false }));
  const whole = [all, ...own(encryptedBuildReads(plan))];
  if (ignore === undefined || builder === "buildpacks" || (builder === "railpack" && railpack)) {
    return whole;
  }
  const rules = "absent" in ignore ? [] : dockerIgnoreRules(ignore.text, context);
  if (rules === undefined) return whole;
  return [all, ...rules, ...own(buildReads(plan, { buildIgnore: ignore }))];
}
