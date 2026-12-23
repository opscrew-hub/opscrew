/**
 * Feature 086's `jsRuntime: "bun"` (T8604): the image of an app that runs its own server on Bun
 * (Elysia, Hono or `Bun.serve`), on the pinned `oven/bun` slim image in both stages.
 *
 * - `build`: the packages `bun.lock` names (`bun install --frozen-lockfile`), the app's build when
 *   it has one, then only its production packages. A private registry's token reaches the two
 *   install steps only, as the BuildKit secret `NPM_TOKEN`.
 * - the image: the built app, its files root's; tini as PID 1 and the shared entrypoint, which
 *   starts `bun --no-install <entry>` as uid 10001. `--no-install` turns Bun's auto-install off, so
 *   the app never downloads code while it runs.
 */
import { OpsCrewError } from "@opscrew/core";
import type { ProjectFacts } from "@opscrew/plan-schema";
import {
  appDirectory,
  atInstallRoot,
  buildValues,
  copy,
  envLine,
  header,
  jsFolderNote,
  type KeptFolders,
  supercronic,
} from "../docker/stacks";
import { IMAGES, type PinArch } from "../pins";
import { checkedJsDockerfile, type JsBuiltApp, jsEntry, pinnedBase, runtimeNote } from "./app";
import { runsPackageTool } from "./commands";
import { jsEntrypointSh } from "./entrypoint";
import { jsImageEnd, npmTokenMount, tiniStages } from "./image";

/** What {@link bunDockerfile} and `denoDockerfile` render the image for. */
export interface JsDockerfileOptions {
  app: JsBuiltApp | undefined;
  port: number;
  /** The app's plan, which the notes name. */
  planFile: string;
  kept: KeptFolders;
  /** The plan's `NPM_TOKEN` is a build secret: the install steps mount it. */
  npmToken: boolean;
  /** Variables marked `buildArg: true`, which the build reads. */
  buildArgs: readonly string[];
  releaseCommand?: string;
  /** The architecture of the pinned supercronic, for a plan with cron jobs. */
  cron?: PinArch;
}

/** Stops the build of an app with packages but no lockfile: `--frozen-lockfile` alone does not. */
const LOCKFILE_CHECK =
  '[ -f bun.lock ] || [ -f bun.lockb ] || bun -e \'const p = await Bun.file("package.json").json(); if (p.workspaces || Object.keys({ ...p.dependencies, ...p.devDependencies, ...p.optionalDependencies }).length > 0) { console.error("OpsCrew: the app has packages but no bun.lock, so the image could get other versions than you tested. Run bun install and commit bun.lock."); process.exit(1); }\'';

/**
 * Leaves out the root package's `prepare` script, which prepares a checkout (Git hooks, say) with
 * development tools: `bun install --production` would run it without them and fail.
 */
const NO_PREPARE =
  'bun -e \'const p = await Bun.file("package.json").json(); if (p.scripts?.prepare !== undefined) { delete p.scripts.prepare; await Bun.write("package.json", JSON.stringify(p, null, 2)); }\'';

/** The Dockerfile of an app on Bun (module comment). */
export function bunDockerfile(facts: ProjectFacts, options: JsDockerfileOptions): string {
  if (facts.packageManager !== "bun" && facts.packageManager !== "none") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `jsRuntime "bun" installs packages with Bun, from bun.lock, and this app uses ${facts.packageManager}.`,
      {
        hint: "Run `bun install`, commit bun.lock and remove the other lockfile (an app without packages gets no lockfile: set packageManager in package.json to a Bun version instead), then run `opscrew design` again. Or remove jsRuntime from app.build.",
      },
    );
  }
  const { port, planFile, kept } = options;
  const dir = appDirectory(facts);
  const entry = jsEntry("bun", options.app, dir);
  const mount = npmTokenMount(options.npmToken);
  const base = pinnedBase(IMAGES.bunSlim.ref);
  const values = buildValues(facts, options.buildArgs);
  const install = (command: string) => `RUN ${mount}${atInstallRoot(facts, dir, command)}`;
  // A migration tool is mostly a development package, so a release command that runs one keeps them.
  const keepsAll = runsPackageTool(options.releaseCommand);
  return checkedJsDockerfile(
    "bun",
    [
      header("bun", base),
      ...runtimeNote("bun", planFile),
      ...jsFolderNote(facts, dir),
      "",
      ...tiniStages(),
      `FROM ${base.ref} AS build`,
      "WORKDIR /app",
      "COPY . .",
      `RUN ${atInstallRoot(facts, dir, LOCKFILE_CHECK)}`,
      install("bun install --frozen-lockfile"),
      ...values.lines,
      ...(facts.build.buildCommand ? [`RUN ${values.mounts}${facts.build.buildCommand}`] : []),
      ...(keepsAll
        ? [
            "# The release command runs a tool of the app's packages, so the development ones stay too.",
          ]
        : [
            "# Only production dependencies go into the image: development ones (TypeScript, test tools)",
            "# stay in this stage.",
            install(
              `${NO_PREPARE} && find . -name node_modules -type d -prune -exec rm -rf {} + && bun install --frozen-lockfile --production`,
            ),
          ]),
      "",
      `FROM ${base.ref} AS runtime`,
      "WORKDIR /app",
      ...supercronic(options.cron, planFile),
      envLine({ NODE_ENV: "production", PORT: String(port), HOST: "0.0.0.0" }),
      copy("COPY --from=build", ["/app"], "./"),
      ...jsImageEnd({
        linux: "debian",
        entrypoint: jsEntrypointSh({
          runtime: "bun",
          folder: entry.folder,
          web: ["bun", "--no-install", entry.file],
        }),
        // Bun keeps its transpiler's cache in the home folder, which is read-only here.
        env: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
        kept,
        planFile,
        port,
      }),
      "",
    ].join("\n"),
  );
}
