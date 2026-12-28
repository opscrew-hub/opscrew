/**
 * The files of a project that git-crypt or git-secret keeps encrypted in Git but opens on the
 * computers of people with the key: on disk they are plain text, whatever their name (feature 116).
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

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
   * pattern git-crypt is set for, or each file by its path where that pattern has others too.
   */
  ignorePatterns: readonly string[];
}

interface AttributeRule {
  /** The folder of its `.gitattributes`, from the repository's top, with a `/` at its end. */
  folder: string;
  pattern: string;
  matches: RegExp;
  /** Whether a file it matches goes through git-crypt. */
  encrypted: boolean;
}

/** A pattern of `.gitattributes`: as in `.gitignore`, except that a folder's name isn't one. */
function patternRegex(pattern: string): RegExp {
  let regex = pattern.includes("/") ? "" : "(?:.*/)?";
  const text = pattern.replace(/^\//, "");
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string;
    if (text.startsWith("**/", i) && (i === 0 || text[i - 1] === "/")) {
      regex += "(?:.*/)?";
      i += 2;
    } else if (text.slice(i) === "**" && text[i - 1] === "/") {
      regex += ".*";
      i++;
    } else if (char === "*") regex += "[^/]*";
    else if (char === "?") regex += "[^/]";
    else if (char === "[" && text.indexOf("]", i + 2) > 0) {
      const end = text.indexOf("]", i + 2);
      const body = text.slice(i + 1, end).replace(/[\\[]/g, "\\$&");
      regex += `[${body.replace(/^[!^]/, "^")}]`;
      i = end;
    } else {
      if (char === "\\" && i + 1 < text.length) i++;
      regex += (text[i] as string).replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
    }
  }
  return new RegExp(`^${regex}$`, "i");
}

/** The lines of a `.gitattributes` file about filters. `macros` collects the ones it defines. */
function attributeRules(
  text: string,
  folder: string,
  macros: Map<string, boolean>,
): AttributeRule[] {
  const rules: AttributeRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [, quoted, bare, attributes = ""] =
      /^\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"#]\S*))\s+(.*)$/.exec(line) ?? [];
    const pattern = quoted ?? bare;
    if (pattern === undefined) continue;
    let encrypted: boolean | undefined;
    for (const attribute of attributes.split(/\s+/)) {
      if (/^[-!]?filter(?:=|$)/.test(attribute)) {
        encrypted = /^filter=git-crypt(?:-|$)/.test(attribute);
      } else encrypted = macros.get(attribute) ?? encrypted;
    }
    if (encrypted === undefined) continue;
    if (pattern.startsWith("[attr]")) macros.set(pattern.slice("[attr]".length), encrypted);
    else rules.push({ folder, pattern, matches: patternRegex(pattern), encrypted });
  }
  return rules;
}

function read(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The folder with the repository's own settings, also in a linked worktree. */
function gitFolder(top: string): string {
  const own = path.join(top, ".git");
  const linked = /^gitdir: (.+)$/m.exec(read(own) ?? "")?.[1];
  if (linked === undefined) return own;
  const folder = path.resolve(top, linked);
  return path.resolve(folder, read(path.join(folder, "commondir"))?.trim() ?? ".");
}

function exists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Every file below `folder`, apart from Git's own and installed packages. */
function walk(folder: string, prefix: string, found: string[]): void {
  let entries: ReturnType<typeof entriesOf>;
  try {
    entries = entriesOf(folder);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile()) found.push(`${prefix}${entry.name}`);
    else if (entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules") {
      walk(path.join(folder, entry.name), `${prefix}${entry.name}/`, found);
    }
  }
}
const entriesOf = (folder: string) => readdirSync(folder, { withFileTypes: true });

/** Reads which files of the project in `root` git-crypt or git-secret opens on this computer. */
export function readOpenedFiles(root: string): OpenedFiles {
  let top = path.resolve(root);
  while (!exists(path.join(top, ".git")) && path.dirname(top) !== top) top = path.dirname(top);
  if (!exists(path.join(top, ".git"))) top = path.resolve(root);
  const inside = path.relative(top, path.resolve(root)).split(path.sep).join("/");
  const prefix = inside === "" ? "" : `${inside}/`;

  const files: string[] = [];
  walk(root, prefix, files);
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
  const rules = [
    ...attributes.flatMap((file) =>
      attributeRules(
        read(path.join(top, file)) ?? "",
        file.slice(0, -".gitattributes".length),
        macros,
      ),
    ),
    ...attributeRules(read(path.join(gitFolder(top), "info", "attributes")) ?? "", "", macros),
  ];
  const listed = (read(path.join(top, ".gitsecret", "paths", "mapping.cfg")) ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/:[0-9a-f]*$/i, ""))
    .filter((file) => file !== "");
  const secret = new Set(listed.map((file) => file.toLowerCase()));

  const matched = (rule: AttributeRule, file: string) =>
    file.toLowerCase().startsWith(rule.folder.toLowerCase()) &&
    rule.matches.test(file.slice(rule.folder.length));
  const opened = (file: string) =>
    secret.has(file.toLowerCase()) ||
    rules.findLast((rule) => matched(rule, file))?.encrypted === true;

  const inProject = files.map((file) => file.slice(prefix.length));
  const now = inProject.filter((file) => opened(`${prefix}${file}`));
  const patterns = new Map<string, RegExp>();
  /** Whether an image without what `pattern` matches is without `file`: a folder goes as a whole. */
  const left = (pattern: RegExp, file: string) =>
    file.split("/").some((_, depth, names) => pattern.test(names.slice(0, depth + 1).join("/")));
  for (const rule of rules) {
    if (!rule.encrypted || !rule.folder.startsWith(prefix)) continue;
    const deep = rule.pattern.includes("/") ? "" : "**/";
    const line = `${rule.folder.slice(prefix.length)}${deep}${rule.pattern.replace(/^\//, "")}`;
    const pattern = patternRegex(line);
    // git-crypt's own guide takes `.gitattributes` out again; no image needs that file.
    const onlyOpened = inProject
      .filter((file) => left(pattern, file))
      .every((file) => opened(`${prefix}${file}`) || file.endsWith(".gitattributes"));
    if (onlyOpened) patterns.set(line.replaceAll("[!", "[^"), pattern);
  }
  const mapped = listed.filter((file) => file.startsWith(prefix));
  for (const file of [...now, ...mapped.map((name) => name.slice(prefix.length))]) {
    // An image's patterns heed case, whatever Git does on this computer.
    if ([...patterns.values()].some(({ source }) => left(new RegExp(source), file))) continue;
    const line = file.replace(/[*?[\]\\]/g, "?");
    patterns.set(line, patternRegex(line));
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
