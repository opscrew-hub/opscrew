/**
 * Finds the blocks of a kind of resource in Terraform HCL. A rule on one attribute of a block has to
 * see all of it and nothing of the next one, whatever braces its strings, comments and nested blocks
 * have, which no regular expression can tell.
 */

/** What one resource block has between its braces. */
export interface HclBlockBody {
  /** With comments, strings and heredocs blanked: what is left is its attributes and blocks. */
  readonly code: string;
  /** With only comments blanked. */
  readonly text: string;
}

const RESOURCE = /\bresource\s+("\s*"|[\w-]+)\s+("\s*"|[\w-]+)\s*\{/g;
const HEREDOC = /<<-?([A-Za-z_][\w-]*)[ \t]*\r?\n/y;

/** The index behind the comment that starts at `at`; `at` itself where none does. */
function commentEnd(hcl: string, at: number): number {
  if (hcl.startsWith("/*", at)) {
    const end = hcl.indexOf("*/", at + 2);
    return end < 0 ? hcl.length : end + 2;
  }
  if (hcl[at] !== "#" && !hcl.startsWith("//", at)) return at;
  const end = hcl.indexOf("\n", at);
  return end < 0 ? hcl.length : end;
}

/** The index behind the `}` of the template (`${`, `%{`) whose text starts at `at`. */
function templateEnd(hcl: string, at: number): number {
  let depth = 1;
  let i = at;
  while (i < hcl.length) {
    const comment = commentEnd(hcl, i);
    if (comment > i) {
      i = comment;
      continue;
    }
    if (hcl[i] === '"') {
      i = stringEnd(hcl, i);
      continue;
    }
    if (hcl[i] === "{") depth += 1;
    if (hcl[i] === "}") depth -= 1;
    i += 1;
    if (depth === 0) return i;
  }
  return i;
}

/** The index behind the string that starts at `at`; a line's end closes one that nothing else does. */
function stringEnd(hcl: string, at: number): number {
  let i = at + 1;
  while (i < hcl.length) {
    const one = hcl[i];
    if (one === '"') return i + 1;
    if (one === "\n") return i;
    if (one === "\\") i += 2;
    else if (hcl.startsWith("$${", i) || hcl.startsWith("%%{", i)) i += 3;
    else if (hcl.startsWith("${", i) || hcl.startsWith("%{", i)) i = templateEnd(hcl, i + 2);
    else i += 1;
  }
  return i;
}

/** The index of the line that ends the heredoc starting at `at`; `undefined` where none starts. */
function heredocEnd(hcl: string, at: number): number | undefined {
  HEREDOC.lastIndex = at;
  const marker = HEREDOC.exec(hcl)?.[1];
  if (marker === undefined) return undefined;
  const last = new RegExp(`^[ \\t]*${marker}(?![\\w-])`, "gm");
  last.lastIndex = HEREDOC.lastIndex;
  return last.exec(hcl)?.index ?? hcl.length;
}

const blank = (text: string) => text.replace(/[^\r\n]/g, " ");

/** `hcl` with its comments and strings blanked, at the same indices. */
function masked(hcl: string): HclBlockBody {
  let code = "";
  let text = "";
  let i = 0;
  while (i < hcl.length) {
    const comment = commentEnd(hcl, i);
    if (comment > i) {
      const gone = blank(hcl.slice(i, comment));
      code += gone;
      text += gone;
      i = comment;
      continue;
    }
    const end = hcl[i] === '"' ? stringEnd(hcl, i) : heredocEnd(hcl, i);
    if (end !== undefined) {
      const said = hcl.slice(i, end);
      // The quotes stay, so that a block's labels can be found.
      code += /^"[\s\S]*"$/.test(said) ? `"${blank(said.slice(1, -1))}"` : blank(said);
      text += said;
      i = end;
      continue;
    }
    code += hcl[i];
    text += hcl[i];
    i += 1;
  }
  return { code, text };
}

/** The bodies of all `resource "<type>"` blocks in `hcl`; one that nothing closes goes to its end. */
export function hclResourceBodies(hcl: string, type: string): HclBlockBody[] {
  const { code, text } = masked(hcl);
  return [...code.matchAll(RESOURCE)].flatMap((head) => {
    const label = text.slice(head.index).match(/^resource\s+"?([^"\s]*)/)?.[1];
    if (label !== type) return [];
    const from = head.index + head[0].length;
    let depth = 1;
    let to = from;
    while (to < code.length && depth > 0) {
      if (code[to] === "{") depth += 1;
      if (code[to] === "}") depth -= 1;
      to += 1;
    }
    const last = depth === 0 ? to - 1 : to;
    return [{ code: code.slice(from, last), text: text.slice(from, last) }];
  });
}
