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

/** The `moved` blocks of an HCL file, their addresses as it writes them. */
export function movedBlocks(source: string): MoveStatement[] {
  return [...source.matchAll(/^[ \t]*moved\s*\{([^{}]*)\}/gm)].flatMap(([, body = ""]) => {
    const [from, to] = ["from", "to"].map(
      (name) => new RegExp(`^\\s*${name}\\s*=\\s*([^\\s#]+)`, "m").exec(body)?.[1],
    );
    return from === undefined || to === undefined ? [] : [{ from, to }];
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
    for (const [, name, source = ""] of file.matchAll(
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
