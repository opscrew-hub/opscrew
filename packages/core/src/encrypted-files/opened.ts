/**
 * The files of a project that git-crypt or git-secret keeps encrypted in Git but opens on the
 * computers of people with the key: on disk they are plain text, whatever their name (feature 116).
 * The project may be anyone's, so nothing in it is followed out of its folder, waited for, or
 * written on as it is.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";
import { nestedCheckouts } from "../foreign-folders";
import { gitSync } from "../git-safety";

/** What a project's `.gitattributes` files and git-secret's list say about its files. */
export interface OpenedFiles {
  /**
   * Whether the file at `file`, from the project's folder with `/`, is one of them, also when it
   * isn't there yet. Ignores case, since macOS and Windows open a file under any case.
   */
  has(file: string): boolean;
  /** Those that are there now, from the project's folder. */
  files: readonly string[];
  /**
   * What keeps them out of an image, as patterns of `.dockerignore` for the project's folder: the
   * pattern git-crypt is set for, or each file by its path where that pattern has others too or
   * would mean something else there. Each is one line that only ever leaves files out.
   */
  ignorePatterns: readonly string[];
}

/** Whether a path matches; a `.dockerignore` heeds case, whatever Git does on this computer. */
type Matcher = (file: string, heedCase?: boolean) => boolean;

interface AttributeRule {
  /** The folder of its `.gitattributes`, from the repository's top, with a `/` at its end. */
  folder: string;
  pattern: string;
  matches: Matcher;
  /** Whether a file it matches goes through git-crypt. */
  encrypted: boolean;
}

/** One character of a pattern, `*` in a name, or `**` for folders. */
type Part = "name" | "folders" | ((char: string, heedCase: boolean) => boolean);

function patternParts(text: string): Part[] {
  const parts: Part[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    const end = char === "[" ? text.indexOf("]", i + 2) : -1;
    if (text.startsWith("**/", i) && (i === 0 || text[i - 1] === "/")) {
      parts.push("folders");
      i += 2;
    } else if (text.slice(i) === "**" && text[i - 1] === "/") {
      parts.push("folders", "name");
      i++;
    } else if (char === "*") parts.push("name");
    else if (char === "?") parts.push((one) => one !== "/");
    else if (end > 0) {
      const body = text.slice(i + 1, end).replace(/[\\[]/g, "\\$&");
      parts.push(oneOf(body.replace(/^[!^]/, "^")));
      i = end;
    } else {
      if (char === "\\" && i + 1 < text.length) i++;
      const own = text[i] as string;
      parts.push((one, heedCase) =>
        heedCase ? one === own : one.toLowerCase() === own.toLowerCase(),
      );
    }
  }
  return parts;
}

/** One character that `body`, what is between `[` and `]`, has; none for a range that isn't one. */
function oneOf(body: string): Part {
  try {
    const exact = new RegExp(`^[${body}]$`);
    const any = new RegExp(`^[${body}]$`, "i");
    return (one, heedCase) => one !== "/" && (heedCase ? exact : any).test(one);
  } catch {
    return () => false;
  }
}

/**
 * A pattern of `.gitattributes`: as in `.gitignore`, except that a folder's name isn't one. Goes
 * back only to the last `*` and the last `**`, so that no pattern takes long.
 */
function patternMatcher(pattern: string): Matcher {
  const parts = patternParts(pattern.replace(/^\//, ""));
  if (!pattern.includes("/")) parts.unshift("folders");
  return (file, heedCase = false) => {
    let part = 0;
    let at = 0;
    let name: { part: number; at: number } | undefined;
    let folders: { part: number; at: number } | undefined;
    while (at < file.length) {
      const next = parts[part];
      if (next === "folders") {
        folders = { part: ++part, at };
        name = undefined;
      } else if (next === "name") name = { part: ++part, at };
      else if (next?.(file[at] as string, heedCase)) {
        part++;
        at++;
      } else if (name !== undefined && file[name.at] !== "/") {
        at = ++name.at;
        part = name.part;
      } else {
        const slash = folders === undefined ? -1 : file.indexOf("/", folders.at);
        if (folders === undefined || slash < 0) return false;
        folders.at = slash + 1;
        at = folders.at;
        part = folders.part;
        name = undefined;
      }
    }
    return parts.slice(part).every((left) => typeof left === "string");
  };
}

/** The longest line of a `.gitattributes` file that Git reads. */
const MAX_ATTRIBUTES_LINE = 2048;

/** The lines of a `.gitattributes` file about filters. `macros` collects the ones it defines. */
function attributeRules(
  text: string,
  folder: string,
  macros: Map<string, boolean>,
): AttributeRule[] {
  const rules: AttributeRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.length > MAX_ATTRIBUTES_LINE) continue;
    const [, quoted, bare, attributes = ""] =
      /^\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"#]\S*))\s+(.*)$/.exec(line) ?? [];
    const pattern = quoted ?? bare;
    // Git has no `!` pattern here.
    if (pattern === undefined || pattern.startsWith("!")) continue;
    let encrypted: boolean | undefined;
    for (const attribute of attributes.split(/\s+/)) {
      if (/^[-!]?filter(?:=|$)/.test(attribute)) {
        encrypted = /^filter=git-crypt(?:-|$)/.test(attribute);
      } else encrypted = macros.get(attribute) ?? encrypted;
    }
    if (encrypted === undefined) continue;
    if (pattern.startsWith("[attr]")) macros.set(pattern.slice("[attr]".length), encrypted);
    else rules.push({ folder, pattern, matches: patternMatcher(pattern), encrypted });
  }
  return rules;
}

/** The largest settings file that is read; a real one has a few lines. */
const MAX_BYTES = 256 * 1024;

/**
 * The text of `file` in `folder`; undefined unless it is an ordinary file of a usual size that is
 * really there: no link, none in a folder that a link takes out of `folder`, no pipe or device.
 */
function read(folder: string, file: string): string | undefined {
  let handle: number | undefined;
  try {
    const parent = realpathSync(path.dirname(path.join(folder, file)));
    const inside = path.relative(realpathSync(folder), parent);
    if (inside.split(path.sep)[0] === ".." || path.isAbsolute(inside)) return undefined;
    const real = path.join(parent, path.basename(file));
    if (!lstatSync(real).isFile()) return undefined;
    // Should it be another file by now: neither a link nor a wait for a pipe. Windows has no such flags.
    handle = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const found = fstatSync(handle);
    return found.isFile() && found.size <= MAX_BYTES ? readFileSync(handle, "utf8") : undefined;
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

/** The folder with the repository's own settings. */
function gitFolder(top: string): string | undefined {
  const own = path.join(top, ".git");
  try {
    if (lstatSync(own).isDirectory()) return own;
    // A linked worktree or a submodule: Git knows which folder it takes.
    const folder = gitSync(["-C", top, "rev-parse", "--git-common-dir"], {
      timeout: 10_000,
    }).replace(/\r?\n$/, "");
    return path.resolve(top, folder);
  } catch {
    return undefined;
  }
}

function exists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Every file below `folder`, apart from Git's own, installed packages and what `skip` says. */
function walk(
  folder: string,
  prefix: string,
  found: string[],
  skip: (prefix: string) => boolean,
): void {
  let entries: ReturnType<typeof entriesOf>;
  try {
    entries = entriesOf(folder);
  } catch {
    return;
  }
  if (entries.some((entry) => entry.name === ".git") && skip(prefix)) return;
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    if (entry.isFile()) found.push(`${prefix}${entry.name}`);
    else if (entry.isDirectory()) {
      walk(path.join(folder, entry.name), `${prefix}${entry.name}/`, found, skip);
    }
  }
}
const entriesOf = (folder: string) => readdirSync(folder, { withFileTypes: true });

/**
 * What a pattern of `.gitattributes` can't have to be a line of `.dockerignore` too: an escape or a
 * character that doesn't show, a start that makes it a comment or brings files back, a `[` without
 * plain characters up to its `]`, a folder outside, or so many `*` that matching takes long.
 */
const NOT_A_LINE =
  /[\\\p{C}\p{Zl}\p{Zp}]|^[!#\s]|\s$|(?:^|\/)\.{0,2}(?:\/|$)|\[(?![!^]?\w+\])|(?:\*[^*]*){5}/u;

/** The line of `.dockerignore` for `file` alone, whatever characters are in its name. */
const lineFor = (file: string): string =>
  file.replace(/[*?[\]\\\p{C}\p{Zl}\p{Zp}]/gu, "?").replace(/^[!#\s]|\s$/g, "?");

/** Where git-secret lists the files it encrypts. */
const SECRET_LIST = ".gitsecret/paths/mapping.cfg";

/** The folder `root` without links on the way to it. */
function realFolder(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

/**
 * Reads which files of the project in `root` git-crypt or git-secret opens on this computer. Those
 * of a checkout of its own below it ({@link nestedCheckouts}) are only among them with
 * `nested: true`, for what must not read one wherever it is.
 */
export function readOpenedFiles(root: string, options: { nested?: boolean } = {}): OpenedFiles {
  const project = realFolder(root);
  let top = project;
  while (!exists(path.join(top, ".git")) && path.dirname(top) !== top) top = path.dirname(top);
  if (!exists(path.join(top, ".git"))) top = project;
  const inside = path.relative(top, project).split(path.sep).join("/");
  const prefix = inside === "" ? "" : `${inside}/`;

  const files: string[] = [];
  const isNested = options.nested === true ? () => false : nestedCheckouts(project);
  walk(
    project,
    prefix,
    files,
    (folder) => folder !== prefix && isNested(folder.slice(prefix.length, -1)),
  );
  files.sort();
  // The folders above the project's count too, then its own, each before those inside it.
  const above = prefix.split("/").slice(0, -1);
  const attributes = [
    ...above.map((_, depth) => [...above.slice(0, depth), ".gitattributes"].join("/")),
    ...files
      .filter((file) => /(?:^|\/)\.gitattributes$/.test(file))
      .sort((a, b) => a.split("/").length - b.split("/").length),
  ];
  const macros = new Map<string, boolean>();
  const git = gitFolder(top);
  const rules = [
    ...attributes.flatMap((file) =>
      attributeRules(read(top, file) ?? "", file.slice(0, -".gitattributes".length), macros),
    ),
    ...attributeRules((git && read(git, "info/attributes")) ?? "", "", macros),
  ];
  const list = read(top, SECRET_LIST);
  const listed = new Set(
    (list ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/:[0-9a-f]*$/i, ""))
      .map((file) => file.toLowerCase()),
  );
  // git-secret itself reads a list that is a link: then each file with a `.secret` beside it counts.
  const unread = list === undefined && exists(path.join(top, SECRET_LIST));
  // Only files that are there, by the names they have: a line of the list could be anything.
  const secret = new Map(
    files
      .flatMap((file) => {
        const plain = /.\.secret$/i.test(file) ? file.slice(0, -7) : undefined;
        const named = plain === undefined ? [file] : [file, plain];
        return named.filter((name) => listed.has(name.toLowerCase()) || (unread && name === plain));
      })
      .map((file) => [file.toLowerCase(), file]),
  );

  const matched = (rule: AttributeRule, file: string) =>
    file.toLowerCase().startsWith(rule.folder.toLowerCase()) &&
    rule.matches(file.slice(rule.folder.length));
  const opened = (file: string) =>
    secret.has(file.toLowerCase()) ||
    rules.findLast((rule) => matched(rule, file))?.encrypted === true;

  const inProject = files.map((file) => file.slice(prefix.length));
  const now = inProject.filter((file) => opened(`${prefix}${file}`));
  const openedNow = new Set(now);
  const patterns = new Map<string, Matcher>();
  /** Whether an image without what `pattern` matches is without `file`: a folder goes as a whole. */
  const left = (pattern: Matcher, file: string, heedCase?: boolean) =>
    file
      .split("/")
      .some((_, depth, names) => pattern(names.slice(0, depth + 1).join("/"), heedCase));
  for (const rule of rules) {
    if (!rule.encrypted || !rule.folder.startsWith(prefix)) continue;
    const deep = rule.pattern.includes("/") ? "" : "**/";
    const line = `${rule.folder.slice(prefix.length)}${deep}${rule.pattern.replace(/^\//, "")}`;
    if (NOT_A_LINE.test(line)) continue;
    const pattern = patternMatcher(line);
    // git-crypt's own guide takes `.gitattributes` out again; no image needs that file.
    const onlyOpened = inProject
      .filter((file) => left(pattern, file))
      .every((file) => openedNow.has(file) || file.endsWith(".gitattributes"));
    if (onlyOpened) patterns.set(line.replaceAll("[!", "[^"), pattern);
  }
  for (const file of [...now, ...[...secret.values()].map((name) => name.slice(prefix.length))]) {
    if ([...patterns.values()].some((pattern) => left(pattern, file, true))) continue;
    const line = lineFor(file);
    patterns.set(line, patternMatcher(line));
  }
  // A pattern such as `*` matches a folder's name too, but only files have a filter.
  const folders = new Set(
    ["", ...inProject].flatMap((file) => {
      const names = file.toLowerCase().split("/");
      return names.map((_, depth) => names.slice(0, depth).join("/"));
    }),
  );
  return {
    has: (file) => !folders.has(file.toLowerCase()) && opened(`${prefix}${file}`),
    files: now,
    ignorePatterns: [...patterns.keys()],
  };
}
