/**
 * The `moved` blocks of a root module together with the ones its server modules bring. An engine
 * reads them all as one set: it refuses a plan when two of them give one address two sources, or
 * one source two targets ("Ambiguous move statements"), and follows one block into the next. A
 * `validate` doesn't look at them.
 */

/** One `moved` block: its addresses, absolute in {@link moveStatements}. */
export interface MoveStatement {
  from: string;
  to: string;
}

/** A comment, to the end of its line or between its marks. */
const COMMENT = /(?:#|\/\/)[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y;
const HEREDOC = /<<-?([\w-]+)[ \t\r]*\n(?:[^\n]*\n)*?[ \t]*\1[ \t\r]*(?=\n|$)/y;
/** The next piece of a string: an escape, a template's start (doubled, it starts none), a sign. */
const PIECE = /\\[\s\S]|\$\$\{|%%\{|[$%]\{|[\s\S]/y;

/** `source` without its comments and its heredocs' text; strings stay as they are. */
function withoutComments(source: string): string {
  // What is open here: a string, or a template in one, with how many braces are open in it.
  const open: ("string" | number)[] = [];
  let out = "";
  let i = 0;
  const at = (pattern: RegExp): string => {
    pattern.lastIndex = i;
    return pattern.exec(source)?.[0] ?? "";
  };
  while (i < source.length) {
    const inside = open.at(-1);
    if (inside === "string") {
      const piece = at(PIECE);
      if (piece === "${" || piece === "%{") open.push(0);
      else if (piece === '"' || piece === "\n") open.pop();
      out += piece;
      i += piece.length;
      continue;
    }
    const comment = at(COMMENT);
    const skipped = comment === "" ? at(HEREDOC) : comment;
    if (skipped !== "") {
      out += comment === "" ? '""' : " ";
      i += skipped.length;
      continue;
    }
    const char = source.charAt(i);
    if (char === '"') open.push("string");
    else if (inside !== undefined && char === "{") open.splice(-1, 1, inside + 1);
    else if (inside !== undefined && char === "}") {
      open.pop();
      if (inside > 0) open.push(inside - 1);
    }
    out += char;
    i += 1;
  }
  return out;
}

/** A block's body and its end: it may hold strings, and no block of its own. */
const BODY = /((?:"(?:\\.|[^"\\])*"|[^"{}])*)\}/y;
/** An address as a `moved` block takes one: names, each maybe with a fixed index. */
const ADDRESS = /^[\w-]+(?:\.[\w-]+|\[(?:\d+|"(?:\\.|[^"\\])*")\])+$/;

/**
 * The `moved` blocks of an HCL file, their addresses as it writes them, without spaces.
 * @throws Error at a block it can't read: left out, it could meet another one unseen.
 */
export function movedBlocks(source: string): MoveStatement[] {
  const text = withoutComments(source);
  return [...text.matchAll(/^[ \t]*moved\s*\{/gm)].map((block) => {
    BODY.lastIndex = block.index + block[0].length;
    const body = BODY.exec(text)?.[1] ?? "";
    const read = (name: "from" | "to"): string => {
      const value = new RegExp(`^\\s*${name}\\s*=(.*)$`, "m").exec(body)?.[1] ?? "";
      // Spaces mean nothing outside a string.
      const address = value.replace(
        /("(?:\\.|[^"\\])*")|\s+/g,
        (_, quoted?: string) => quoted ?? "",
      );
      if (ADDRESS.test(address)) return address;
      throw new Error(
        `OpsCrew can't read a moved block of its infrastructure files: "${name}" is ${address === "" ? "missing" : `"${address}", which is no fixed address`}.`,
      );
    };
    return { from: read("from"), to: read("to") };
  });
}

/**
 * Every `moved` block of a root module's `files` and of the modules it calls, whose files
 * `moduleFiles` gives by their source, with absolute addresses.
 */
export async function moveStatements(
  files: readonly string[],
  moduleFiles: (source: string) => Promise<readonly string[]> | readonly string[],
): Promise<MoveStatement[]> {
  const statements = files.flatMap(movedBlocks);
  for (const file of files) {
    for (const [, name, source = ""] of withoutComments(file).matchAll(
      /^module "([^"]+)" \{\s*source\s*=\s*"([^"]+)"/gm,
    )) {
      for (const { from, to } of (await moduleFiles(source)).flatMap(movedBlocks)) {
        statements.push({ from: `module.${name}.${from}`, to: `module.${name}.${to}` });
      }
    }
  }
  return statements;
}

/** Each address that two of `statements` move to different places, or from different ones. */
export function ambiguousMoves(statements: readonly MoveStatement[]): string[] {
  const ambiguous = new Set<string>();
  for (const [i, one] of statements.entries()) {
    for (const other of statements.slice(i + 1)) {
      if (one.to === other.to && one.from !== other.from) ambiguous.add(one.to);
      if (one.from === other.from && one.to !== other.to) ambiguous.add(one.from);
    }
  }
  return [...ambiguous];
}

/** Where `statements` take the resource at `address`, one block after the other. */
export function followMoves(statements: readonly MoveStatement[], address: string): string {
  let at = address;
  const seen = new Set<string>();
  while (!seen.has(at)) {
    seen.add(at);
    const next = statements.find(({ from }) => at === from || at.startsWith(`${from}.`));
    if (next !== undefined) at = next.to + at.slice(next.from.length);
  }
  return at;
}
