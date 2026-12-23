import type { Redactor } from "./redact";

/** `placeholder` once for each line of `secret` that has text. */
function eachLine(secret: string, placeholder: string): string {
  return secret.replace(/[^\r\n]+/g, () => placeholder);
}

/**
 * `redactor.redact` for a text whose lines are counted, such as a file a part of which is shown: each
 * line of a secret that spans several (a key, a registered value) becomes the placeholder, so the
 * text keeps its lines.
 */
export function lineRedactor(redactor: Redactor): (text: string) => string {
  return (text) => {
    let out = text;
    for (const [literal, placeholder] of redactor.literalsByLength()) {
      if (out.includes(literal)) out = out.split(literal).join(eachLine(literal, placeholder));
    }
    for (const { rule, pattern } of redactor.rules) {
      // The rules that mask a whole block; a value beside a label is one line.
      if (rule.group !== undefined || rule.validate !== undefined) continue;
      out = out.replace(pattern, (match) =>
        match.includes("\n") ? eachLine(match, `[REDACTED:${rule.id}]`) : match,
      );
    }
    return redactor.redact(out);
  };
}
