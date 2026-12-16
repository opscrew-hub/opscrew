/**
 * Feature 083's Dockerfile helpers, which the PHP runtime renderers share. Internal: the package's
 * root doesn't export them.
 */

/** The end marker of the heredocs {@link heredoc} writes. */
export const HEREDOC = "OPSCREW_EOF";

/**
 * A `COPY` heredoc writing `content` to `path` in the files stage, executable for a script. The
 * content can't hold the heredoc's end marker, nor a line the shared check's Dockerfile reading
 * would take for a `FROM`.
 */
export function heredoc(path: string, content: string): string[] {
  for (const line of content.split("\n")) {
    if (line === HEREDOC || /^\s*from\s/i.test(line)) {
      throw new Error(`OpsCrew's file ${path} has a line a Dockerfile heredoc can't hold: ${line}`);
    }
  }
  const chmod = path.endsWith(".sh") ? "--chmod=755 " : "";
  return [`COPY ${chmod}<<'${HEREDOC}' ${path}`, `${content.trimEnd()}`, HEREDOC];
}

/** `steps` as one `RUN`, each step after the first on its own `&&` line. */
export function runLines(steps: readonly string[]): string[] {
  return steps.map(
    (step, i) => `${i === 0 ? "RUN " : "    && "}${step}${i < steps.length - 1 ? " \\" : ""}`,
  );
}
