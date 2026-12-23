/**
 * The step that takes package registry tokens out of the Node.js images of a plan without
 * `app.build.jsRuntime`. Those images copy the repository, so an `.npmrc` with a token in it would
 * go into them. Their build installs with that token and has no other way to get it, so
 * `.dockerignore` can't leave the file out, as it does for a JavaScript runtime (feature 086): the
 * build stage blanks the token once everything is installed, before the image copies its files.
 */
import { shellQuote } from "../runtime/services";

/**
 * What `sed -E` does to `.npmrc` and `.yarnrc.yml`: only the credential goes, since Yarn reads its
 * other settings (`yarnPath`, `nodeLinker`) when it starts the app.
 */
const BLANK_TOKENS = [
  "s/(_(authToken|auth|password)[[:space:]]*=).*/\\1/",
  `s/(npmAuth(Token|Ident)["']?[[:space:]]*:[[:space:]]*)("[^"]*"|'[^']*'|[$][{][^}]*[}]|[^][:space:],}#]+)/\\1""/g`,
];

/**
 * The lines that take the tokens out of `files` (settings files, from the repository's root) in
 * `folder`, where the image's files are gathered. None when there are no such files. Node.js
 * doesn't read Bun's settings, so those files are removed.
 */
export function withoutNpmTokens(files: readonly string[] = [], folder: string): string[] {
  if (files.length === 0) return [];
  const at = (list: readonly string[]) => list.map((f) => shellQuote(`${folder}/${f}`)).join(" ");
  const bun = files.filter((file) => file.endsWith("bunfig.toml"));
  const others = files.filter((file) => !bun.includes(file));
  const script = BLANK_TOKENS.map((expression) => `-e ${shellQuote(expression)}`).join(" ");
  return [
    "# A package registry's token is written in these settings files: the image gets them without it.",
    ...(others.length === 0
      ? []
      : [
          `RUN for file in ${at(others)}; do \\`,
          `    if [ -f "$file" ]; then sed -i -E ${script} "$file" || exit 1; fi; \\`,
          "  done",
        ]),
    ...(bun.length === 0 ? [] : [`RUN rm -f ${at(bun)}`]),
  ];
}
