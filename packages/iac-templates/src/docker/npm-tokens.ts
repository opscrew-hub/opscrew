/**
 * The step that takes package registry tokens out of the images whose build installs npm packages
 * with the repository's own settings files: the Node.js images of a plan without
 * `app.build.jsRuntime`, and a PHP app's with a front end. Those images copy the repository, so an
 * `.npmrc` with a token in it would go into them. Their build installs with that token and has no
 * other way to get it, so `.dockerignore` can't leave the file out, as it does for the other
 * images: the last build stage empties the token once everything is installed, before the image
 * copies its files, and fails when it can't.
 */
import { escapeRegExp } from "@opscrew/core";
import { shellQuote } from "../runtime/services";

/**
 * The patterns of the step, and of {@link blankNpmTokens}: only the credential goes, since Yarn
 * reads its other settings (`yarnPath`, `nodeLinker`) when it starts the app.
 */
const PATTERNS = {
  /** `.npmrc`: the rest of the line after the key. */
  npm: /(_(?:authToken|auth|password)(?:\[\])?["']?\s*=).*/,
  /** Yarn 1's `.yarnrc`: a space between the key and its value. */
  yarn: /(_(?:authToken|auth|password)["']?)(?:\s*[:=]\s*|\s+)\S.*/,
  /** A key with a credential in `.yarnrc.yml`. */
  key: /(?<![\w-])npmAuth(?:Token|Ident)["']?\s*:/,
  /** Its value inside `{ … }`, where the line goes on after it. */
  inside:
    /((?<![\w-])npmAuth(?:Token|Ident)["']?\s*:\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s,{}[\]"'#&*!|>%@`](?:(?!\s#)[^,{}[\]])*?)(?=\s*[,}])/g,
  /** The emptied key, on a line without its comment. */
  empty: /^npmAuth(?:Token|Ident)["']?\s*:\s*""\s*(?:[,}]|$)/,
  /** A value in quotes that end on another line. */
  open: /^\s*(?:"(?:[^"\\]|\\.)*\\?|'(?:[^']|'')*)$/,
  /** A value in quotes with the end of `{ … }`, or its next setting, after it. */
  bounded: /^\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*[,}]/,
  /** A value on the lines after it. */
  block: /[|>][-+\d]*\s*(?:\s#.*)?$/,
  /** A credential's key, wherever it is on a line. */
  named: /npmAuth(?:Token|Ident)/g,
} as const;

/** What {@link blankNpmTokens} made of a settings file. */
export interface BlankedNpmSettings {
  text: string;
  /** A credential is left, or part of one: the file writes it in a form the step doesn't read. */
  left: boolean;
}

/**
 * `text`, the settings file `file`'s, as the images' build leaves it ({@link withoutNpmTokens}):
 * the same rules, here so that design knows before a build which file they can't empty. A password
 * in a registry's address stays.
 */
export function blankNpmTokens(file: string, text: string): BlankedNpmSettings {
  const parts = text.split(/(\r\n|\r|\n)/);
  if (!file.endsWith(".yml")) {
    const pattern = file.endsWith(".yarnrc") ? PATTERNS.yarn : PATTERNS.npm;
    const emptied = file.endsWith(".yarnrc") ? '$1 ""' : "$1";
    return { text: parts.map((line) => line.replace(pattern, emptied)).join(""), left: false };
  }
  let left = false;
  const indent = (line: string) => line.length - line.trimStart().length;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i] ?? "";
    const key = PATTERNS.key.exec(line);
    if (key !== null) {
      const end = key.index + key[0].length;
      const value = line.slice(end);
      if (line.slice(0, key.index).includes("{") || PATTERNS.bounded.test(value)) {
        parts[i] = line.replace(PATTERNS.inside, '$1""');
      } else {
        parts[i] = `${line.slice(0, end)} ""`;
        left ||= PATTERNS.open.test(value);
        const next = parts.find((l, n) => n > i && n % 2 === 0 && l.trim() !== "") ?? "";
        const goesOn = !next.trimStart().startsWith("#") || PATTERNS.block.test(value);
        left ||= !line.trimStart().startsWith("#") && indent(next) > indent(line) && goesOn;
      }
    }
    const code = (parts[i] ?? "").replace(/(?:^|\s)#.*$/, "");
    for (const { index } of code.matchAll(PATTERNS.named)) {
      left ||= !PATTERNS.empty.test(code.slice(index));
    }
  }
  return { text: parts.join(""), left };
}

/**
 * {@link blankNpmTokens} for the files it is given, as the build stage's Node.js runs it: in syntax
 * that Node.js 10 has, since the image's version is the one the app names.
 */
const SCRIPT = [
  'const fs = require("fs");',
  `const [NPM, YARN] = [${PATTERNS.npm}, ${PATTERNS.yarn}];`,
  `const [KEY, INSIDE] = [${PATTERNS.key}, ${PATTERNS.inside}];`,
  `const [EMPTY, OPEN] = [${PATTERNS.empty}, ${PATTERNS.open}];`,
  `const [BOUNDED, BLOCK] = [${PATTERNS.bounded}, ${PATTERNS.block}];`,
  `const NAMED = ${PATTERNS.named};`,
  "const indent = (line) => line.length - line.trimStart().length;",
  "for (const file of process.argv.slice(2)) {",
  "  if (!fs.existsSync(file)) continue;",
  '  const parts = fs.readFileSync(file, "utf8").split(/(\\r\\n|\\r|\\n)/);',
  "  let left = false;",
  "  for (let i = 0; i < parts.length; i += 2) {",
  "    const line = parts[i];",
  '    if (!file.endsWith(".yml")) {',
  '      parts[i] = file.endsWith(".yarnrc") ? line.replace(YARN, \'$1 ""\') : line.replace(NPM, "$1");',
  "      continue;",
  "    }",
  "    const key = KEY.exec(line);",
  "    if (key !== null) {",
  "      const end = key.index + key[0].length;",
  "      const value = line.slice(end);",
  '      if (line.slice(0, key.index).includes("{") || BOUNDED.test(value)) {',
  "        parts[i] = line.replace(INSIDE, '$1\"\"');",
  "      } else {",
  "        parts[i] = line.slice(0, end) + ' \"\"';",
  "        left = left || OPEN.test(value);",
  '        const next = parts.find((l, n) => n > i && n % 2 === 0 && l.trim() !== "") || "";',
  '        const goesOn = !next.trimStart().startsWith("#") || BLOCK.test(value);',
  '        const comment = line.trimStart().startsWith("#");',
  "        left = left || (!comment && indent(next) > indent(line) && goesOn);",
  "      }",
  "    }",
  '    const code = parts[i].replace(/(?:^|\\s)#.*$/, "");',
  "    for (let at = NAMED.exec(code); at !== null; at = NAMED.exec(code)) {",
  "      left = left || !EMPTY.test(code.slice(at.index));",
  "    }",
  "  }",
  "  if (left) {",
  '    console.error("OpsCrew can\'t take the package registry\'s token out of " + file + ": write npmAuthToken and npmAuthIdent each on a line of its own, with the value in double quotes on that line.");',
  "    process.exit(1);",
  "  }",
  '  fs.writeFileSync(file, parts.join(""));',
  "}",
];

/**
 * The lines that take the tokens out of `files` (settings files, from the root of `folder`) in
 * `folder`, where the image's files are gathered, in a stage with Node.js. None when there are no
 * such files. Node.js doesn't read Bun's settings, so those files are removed.
 */
export function withoutNpmTokens(files: readonly string[] = [], folder: string): string[] {
  if (files.length === 0) return [];
  const at = (list: readonly string[]) => list.map((f) => shellQuote(`${folder}/${f}`)).join(" ");
  const bun = files.filter((file) => file.endsWith("bunfig.toml"));
  const others = files.filter((file) => !bun.includes(file));
  return [
    "# A package registry's token is written in these settings files: the image gets them without it.",
    ...(others.length === 0 ? [] : [`RUN node - ${at(others)} <<'EOF'`, ...SCRIPT, "EOF"]),
    ...(bun.length === 0 ? [] : [`RUN rm -f ${at(bun)}`]),
  ];
}

/**
 * Whether `dockerfile` has the step for `file` ({@link withoutNpmTokens}), a settings file from the
 * root of the folder the image's files are gathered in: `/app`, or `/out` for Next.js.
 */
export function takesNpmTokenOut(dockerfile: string, file: string): boolean {
  return ["/app", "/out"].some((folder) => {
    const path = escapeRegExp(shellQuote(`${folder}/${file}`));
    return new RegExp(`^RUN (?:node -|rm -f)(?: .*)? ${path}(?: |$)`, "m").test(dockerfile);
  });
}
