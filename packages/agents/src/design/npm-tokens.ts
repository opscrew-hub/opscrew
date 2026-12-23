/**
 * The npm, Yarn and Bun settings files in a repository that hold a package registry's token, and
 * what keeps the token out of the image OpsCrew's build makes: nothing written in those files may
 * go on into an image.
 */
import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRunner } from "@opscrew/contracts";
import { listText, readTextIfExists } from "@opscrew/core";
import { blankNpmTokens, detectStack, takesNpmTokenOut } from "@opscrew/iac-templates";
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import {
  holdsNpmToken,
  isNpmSettingsFile,
  npmTokens,
  npmTokenVariable,
  yarnDocument,
} from "@opscrew/secops";
import { appDirOf, buildContextFor } from "./code-changes";

/** The folders the walk leaves out: no image is given Git's data, nor the installed packages. */
const LEFT_OUT = new Set([".git", "node_modules"]);

/**
 * The npm, Yarn and Bun settings files that hold a package registry's token in their text, in
 * `folder` (default the repository's root) or below it: the part an image copies. It looks in
 * every folder, those that `.gitignore` matches or that are named like a build's output too: a
 * file in one that git tracks is copied with the rest.
 */
export async function npmTokenFiles(root: string, folder = "."): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(join(root, ...dir.split("/")), { withFileTypes: true }).catch(
      (): Dirent[] => [],
    );
    for (const entry of entries) {
      const path = dir === "." ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!LEFT_OUT.has(entry.name)) await walk(path);
      } else if (entry.isFile() && isNpmSettingsFile(entry.name)) {
        const text = await readTextIfExists(join(root, ...path.split("/"))).catch(() => undefined);
        if (text !== undefined && holdsNpmToken(path, text)) found.push(path);
      }
    }
  };
  await walk(folder);
  return found.sort();
}

/**
 * Those of `files` (from the repository's root) that git doesn't track, such as a developer's own
 * `.npmrc`: they are on this computer, and not in a copy of the repository. None when git can't say.
 */
export async function untrackedFiles(
  runner: CommandRunner,
  root: string,
  files: readonly string[],
): Promise<string[]> {
  if (files.length === 0) return [];
  const listed = await runner
    .run("git", ["-C", root, "--literal-pathspecs", "ls-files", "--others", "-z", "--", ...files])
    .catch(() => undefined);
  if (listed?.exitCode !== 0) return [];
  const others = new Set(listed.stdout.split("\0"));
  return files.filter((file) => others.has(file));
}

/** The settings files with a token in what an image copies, and what becomes of them there. */
export interface ImageNpmTokens {
  /** From the repository's root. */
  files: string[];
  /**
   * `emptied`: OpsCrew's Dockerfile installs npm packages with them, then empties the token.
   * `ignored`: its `.dockerignore` keeps them out. `copied`: another builder's image has them.
   */
  use: "emptied" | "ignored" | "copied";
}

/** What becomes of such files in the image of an app with `facts` built as `build` says. */
function useOf(
  facts: ProjectFacts,
  build: Pick<AppBuild, "builder" | "runtime" | "jsRuntime" | "rubyRuntime"> | undefined,
): ImageNpmTokens["use"] | undefined {
  if (build?.builder === "railpack" || build?.builder === "buildpacks") return "copied";
  if (build !== undefined && build.builder !== "generated-dockerfile") return undefined;
  if (build?.jsRuntime !== undefined || build?.rubyRuntime !== undefined) return "ignored";
  const stack = detectStack(facts);
  switch (build?.runtime.language ?? (stack?.startsWith("python-") ? "python" : "node")) {
    case "node":
      return stack === "node-server" || stack === "next-standalone" ? "emptied" : undefined;
    case "php":
      return facts.build.buildCommand === undefined ? "ignored" : "emptied";
    case "python":
      return "ignored";
    // The others' images get what the build made of the code, not the code.
    default:
      return undefined;
  }
}

/** {@link ImageNpmTokens} for the repository at `root`, or undefined without such files. */
export async function imageNpmTokens(
  root: string,
  facts: ProjectFacts,
  build: Parameters<typeof useOf>[1],
): Promise<ImageNpmTokens | undefined> {
  const use = useOf(facts, build);
  if (use === undefined) return undefined;
  // The JavaScript images copy the whole repository, Railpack's and Buildpacks' the folder they
  // build from, and the others only the app's folder.
  const whole =
    build?.jsRuntime !== undefined ||
    (use === "emptied" && (build?.runtime.language ?? "node") === "node");
  const folder =
    use === "copied" && build !== undefined
      ? buildContextFor(facts, build.builder)
      : whole
        ? "."
        : appDirOf(facts);
  const files = await npmTokenFiles(root, folder);
  return files.length === 0 ? undefined : { files, use };
}

/** `data` with every credential's value emptied. */
function emptied(data: unknown): unknown {
  if (Array.isArray(data)) return data.map(emptied);
  if (typeof data !== "object" || data === null) return data;
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      key === "npmAuthToken" || key === "npmAuthIdent" ? "" : emptied(value),
    ]),
  );
}

/** Below this length a credential's text can be in a file by chance. */
const TELLING_LENGTH = 6;

/**
 * Whether the image's build takes every credential out of `text`, the settings file `file`'s, and
 * changes nothing else a program reads in it. A password in an address isn't counted.
 */
export function emptiesNpmTokens(file: string, text: string): boolean {
  const { text: after, left } = blankNpmTokens(file, text);
  const values = (of: string) => npmTokens(file, of).filter(({ form }) => form === "value");
  if (left || values(after).length > 0) return false;
  const parts = values(text).flatMap(({ secret }) => [
    secret,
    secret.slice(secret.indexOf(":") + 1),
  ]);
  if (parts.some((part) => part.length >= TELLING_LENGTH && after.includes(part))) return false;
  if (!file.endsWith(".yml")) return true;
  const [before, then] = [yarnDocument(text), yarnDocument(after)];
  if (before.errors.length > 0 || then.errors.length > 0) return false;
  try {
    return JSON.stringify(emptied(before.toJS())) === JSON.stringify(then.toJS());
  } catch {
    // An alias whose anchor was in the emptied value, or too many aliases to follow.
    return false;
  }
}

/** What design says of the settings files with a token in a repository. */
export interface NpmTokenCheck {
  /** Files whose token the image's build can't take out: design stops. */
  refused: string[];
  warnings: string[];
}

/**
 * What design says of `tokens` ({@link imageNpmTokens}) for an app whose Dockerfile is at `path`:
 * `existing` is its text, or undefined before adapt writes it. Git doesn't track `untracked`
 * ({@link untrackedFiles}), so no image built from the repository gets them. A Ruby and a JavaScript
 * runtime have a warning of their own.
 */
export async function checkNpmTokens(
  root: string,
  { files: all, use }: ImageNpmTokens,
  {
    path,
    existing,
    folder,
    untracked,
    command,
  }: {
    path: string;
    existing: string | undefined;
    folder: string;
    untracked: readonly string[];
    command: string;
  },
): Promise<NpmTokenCheck> {
  const own = all.filter((file) => untracked.includes(file));
  if (own.length > 0) {
    const files = all.filter((file) => !own.includes(file));
    const rest =
      files.length === 0
        ? { refused: [], warnings: [] }
        : await checkNpmTokens(
            root,
            { files, use },
            { path, existing, folder, untracked: [], command },
          );
    const [holds, it] = own.length === 1 ? ["holds", "it"] : ["hold", "them"];
    return {
      refused: rest.refused,
      warnings: [
        ...rest.warnings,
        `Git doesn't track ${listText(own)}, which ${holds} a package registry's token: unless ${it === "it" ? "it was" : "they were"} committed before, the token is only on this computer, and an image built from the repository doesn't have it. Keep ${it} out of Git.`,
      ],
    };
  }
  const files = all;
  const [holds, it] = files.length === 1 ? ["holds", "it"] : ["hold", "them"];
  const found = `${listText(files)} ${holds} a package registry's token`;
  const revoke = "Revoke the token if someone else has had a copy.";
  if (use === "ignored") {
    return {
      refused: [],
      warnings: [
        `${found}, which anyone with a copy of the repository can use. OpsCrew's .dockerignore keeps ${it} out of the image. ${revoke}`,
      ],
    };
  }
  if (use === "copied") {
    const variables = [...new Set(files.map(npmTokenVariable))].join(" or ");
    return {
      refused: [],
      warnings: [
        `${found}, and Railpack and Buildpacks copy ${it} into the image, so anyone with a copy of the image could use it. Revoke the token. On Railpack, write ${variables} in its place and add NPM_TOKEN to app.env with secret: true and buildSecret: true. Buildpacks can't give its build a secret: when the app needs private packages, build it with Railpack or with OpsCrew's own Dockerfile (app.build.builder: generated-dockerfile and chosen: user in opscrew/plan.yaml, then \`${command}\`).`,
      ],
    };
  }
  const texts = new Map<string, string>();
  for (const file of files) {
    texts.set(file, (await readTextIfExists(join(root, ...file.split("/")))) ?? "");
  }
  // The Dockerfile removes Bun's settings; the others it empties, all but an address.
  const kept = files.filter((file) => !file.endsWith("bunfig.toml"));
  const has = (file: string, form: "value" | "address") =>
    npmTokens(file, texts.get(file) ?? "").some((token) => token.form === form);
  const inImage = (file: string) => (folder === "." ? file : file.slice(folder.length + 1));
  const takenOut =
    existing === undefined || files.every((file) => takesNpmTokenOut(existing, inImage(file)));
  if (!takenOut) {
    return {
      refused: [],
      warnings: [
        `${found}, and ${path} doesn't keep it out of the image, so anyone with a copy of the image could use it. Revoke the token. Then delete ${path} and run \`opscrew analyze\`, \`${command}\` and \`opscrew adapt\`: adapt writes a Dockerfile that takes the token out.`,
      ],
    };
  }
  const refused = kept.filter((file) => !emptiesNpmTokens(file, texts.get(file) ?? ""));
  const addresses = kept.filter((file) => has(file, "address"));
  return {
    refused,
    warnings: [
      ...(files.every((file) => addresses.includes(file) && !has(file, "value"))
        ? []
        : [
            `${found}, which anyone with a copy of the repository can use. OpsCrew's Dockerfile installs with ${it} and takes the token out before it makes the image. ${revoke}`,
          ]),
      ...addresses.map(
        (file) =>
          `${file} has a password in a registry's address, which stays in the image, so anyone with a copy of the image could use it. Revoke it, and write the new one as a setting of its own (${file.endsWith(".yml") ? 'npmAuthIdent: "name:password"' : "//registry.example/:_authToken=…"}), which OpsCrew's Dockerfile takes out before it makes the image.`,
      ),
    ],
  };
}

/** How to write what {@link checkNpmTokens} refuses. */
export const NPM_TOKEN_FORM =
  'Write npmAuthToken and npmAuthIdent each on a line of its own with the value in double quotes on that line (npmAuthToken: "…"), and the token nowhere else in the file, comments included.';
