/**
 * What the Bun and Deno images need to know of the app (feature 086), and how each starts it. The
 * facts are detection's (`detectJsRuntime` in `@opscrew/detect`); design passes them on.
 */
import { posix } from "node:path";
import { OpsCrewError } from "@opscrew/core";
import type { JsRuntime } from "@opscrew/plan-schema";
import { checkJsRuntimeConfig } from "@opscrew/secops";
import type { BaseImage } from "../docker/images";

/** What detection found of an app on a JavaScript runtime. Paths are repo-relative. */
export interface JsBuiltApp {
  /** The file Bun or Deno is given, which may be build output. Not needed for Node.js. */
  entry?: string;
  /** Deno serves the module's default export: the app starts with `deno serve`. */
  serve?: boolean;
  /** `deno.json` has a `build` task, or package.json a `build` script, which `deno task` runs. */
  buildTask?: boolean;
  /** npm and Yarn settings files with a registry's token written in them, kept out of the image. */
  npmTokenFiles?: readonly string[];
}

/** Where the image starts the app: its folder, and the entry file from there. */
export interface JsEntry {
  /** The app's folder in the image. */
  folder: string;
  /** The entry file as the runtime is given it: `./src/index.ts`. */
  file: string;
}

/** `app`'s entry file in the image, for an app in folder `dir` of the repository. */
export function jsEntry(runtime: JsRuntime, app: JsBuiltApp | undefined, dir: string): JsEntry {
  const entry = app?.entry;
  if (entry === undefined) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew can't write the Dockerfile for jsRuntime "${runtime}" without the file that starts the app's server.`,
      {
        hint: `Name it in the app's start command, such as "${runtime === "deno" ? "deno run main.ts" : "bun src/index.ts"}", then run \`opscrew design\` again.`,
      },
    );
  }
  const path = posix.normalize(entry);
  // Detection reads it from the repository's own listing; this keeps a bad one out of the image.
  if (!/^[^\p{Cc}\\]+$/u.test(entry) || /^(?:\/|\.\.(?:\/|$)|-)/.test(path) || path === ".") {
    throw new Error(`The app's entry file must be a path in the repository: ${entry}`);
  }
  const relative = dir === "." ? path : posix.relative(dir, path);
  return {
    folder: dir === "." ? "/app" : `/app/${dir}`,
    file: relative.startsWith("../") ? relative : `./${relative}`,
  };
}

/** A {@link BaseImage} of OpsCrew's own pin `ref`. */
export function pinnedBase(ref: string): BaseImage {
  return { ref, tag: ref.replace(/@.*$/, ""), tagOnly: false };
}

/** Where a Dockerfile notes its runtime, which design reads back (`jsDockerfileWarning`). */
export function runtimeNote(runtime: JsRuntime, planFile: string): string[] {
  return [
    `# The app runs on ${{ node: "Node.js", bun: "Bun", deno: "Deno" }[runtime]} (jsRuntime "${runtime}" in ${planFile}), as uid 10001 under tini.`,
  ];
}

/**
 * `dockerfile` once it passes OpsCrew's own check of a JavaScript runtime's image. A finding is a
 * fault of the renderer's, never of the app's.
 */
export function checkedJsDockerfile(runtime: JsRuntime, dockerfile: string): string {
  const [finding] = checkJsRuntimeConfig({
    runtime,
    files: [{ path: "Dockerfile", content: dockerfile }],
  });
  if (finding !== undefined) {
    throw new Error(
      `The Dockerfile OpsCrew wrote for jsRuntime "${runtime}" fails its own check ${finding.ruleId} (line ${finding.line}): ${finding.title}.`,
    );
  }
  return dockerfile;
}
