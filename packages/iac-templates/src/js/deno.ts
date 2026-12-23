/**
 * Feature 086's `jsRuntime: "deno"` (T8605): the image of an app that runs its own server on Deno
 * (Fresh, Oak, Hono or `Deno.serve`): the pinned `deno` binary on the pinned Debian slim image, in
 * both stages.
 *
 * - `build`: every module `deno.lock` names, cached in `DENO_DIR` in the app's folder
 *   (`deno install --frozen`, then `deno cache --frozen` of the entry file), and the app's `build`
 *   task when it has one. A private registry's token reaches the download steps only, as the
 *   BuildKit secret `NPM_TOKEN`.
 * - the image: the built app and that cache, root's; tini as PID 1 and the shared entrypoint,
 *   which starts Deno as uid 10001 with `--cached-only --frozen`, so it downloads nothing while it
 *   runs, `--no-prompt`, and only the permissions the plan lists.
 *
 * The permissions are the plan's `app.build.denoPermissions` alone, whose schema has no way to
 * grant everything, run programs or load native code. The flags of the app's own start command are
 * not carried over. Without the field, the app gets none.
 */
import { OpsCrewError } from "@opscrew/core";
import type { AppBuild, ProjectFacts } from "@opscrew/plan-schema";
import {
  appDirectory,
  atInstallRoot,
  buildValues,
  copy,
  envLine,
  header,
  jsFolderNote,
  supercronic,
} from "../docker/stacks";
import { IMAGES } from "../pins";
import { checkedJsDockerfile, jsEntry, pinnedBase, runtimeNote } from "./app";
import type { JsDockerfileOptions } from "./bun";
import { jsEntrypointSh, shWord } from "./entrypoint";
import { jsImageEnd, npmTokenMount, tiniStages } from "./image";

/** Where the image keeps the modules the build cached: with the app, so both are copied at once. */
export const DENO_CACHE = "/app/.deno-cache";

/**
 * What the entrypoint may be given as a permission, whatever read the plan: the schema's grammar,
 * with no `..` in a path.
 */
const PERMISSION = /^(?:net|env|(?:read|write)(?!=.*\.\.))(?:=[A-Za-z0-9_.:/,-]+)?$/;

/** Deno's `--allow-*` flags for `permissions` (`app.build.denoPermissions`). */
export function denoPermissionFlags(permissions: readonly string[] = []): string[] {
  return permissions.map((permission) => {
    if (!PERMISSION.test(permission)) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        "app.build.denoPermissions has an entry OpsCrew can't give Deno.",
        {
          hint: 'List only "net", "env", "read" and "write", such as "net=0.0.0.0:3000", with no ".." in a path.',
        },
      );
    }
    return `--allow-${permission}`;
  });
}

/** The Dockerfile of an app on Deno (module comment). */
export function denoDockerfile(
  facts: ProjectFacts,
  options: JsDockerfileOptions & Pick<AppBuild, "denoPermissions">,
): string {
  const { app, port, planFile, kept } = options;
  const dir = appDirectory(facts);
  const entry = jsEntry("deno", app, dir);
  const mount = npmTokenMount(options.npmToken);
  const base = pinnedBase(IMAGES.debianBookwormSlim.ref);
  const deno = `COPY --from=${IMAGES.denoBin.ref} /deno /usr/local/bin/deno`;
  const values = buildValues(facts, options.buildArgs);
  const inApp = (command: string) => (dir === "." ? command : `cd ${shWord(dir)} && ${command}`);
  const settings = { DENO_DIR: DENO_CACHE, DENO_NO_UPDATE_CHECK: "1" };
  const locked = ["--no-prompt", "--cached-only", "--frozen"];
  const allowed = denoPermissionFlags(options.denoPermissions);
  return checkedJsDockerfile(
    "deno",
    [
      header("deno", base),
      ...runtimeNote("deno", planFile),
      ...jsFolderNote(facts, dir),
      "",
      ...tiniStages(),
      `FROM ${base.ref} AS build`,
      deno,
      envLine(settings),
      "WORKDIR /app",
      "COPY . .",
      "# Every module comes from deno.lock: an out-of-date or missing one stops the build.",
      `RUN ${mount}${atInstallRoot(facts, dir, "deno install --frozen")}`,
      ...values.lines,
      ...(app?.buildTask === true ? [`RUN ${values.mounts}${inApp("deno task build")}`] : []),
      `RUN ${mount}${inApp(`deno cache --frozen ${shWord(entry.file)}`)}`,
      "",
      `FROM ${base.ref} AS runtime`,
      deno,
      "WORKDIR /app",
      ...supercronic(options.cron, planFile),
      envLine({
        NODE_ENV: "production",
        PORT: String(port),
        // Deno.serve and deno serve listen here, whatever port the code names.
        DENO_SERVE_ADDRESS: `tcp:0.0.0.0:${port}`,
      }),
      copy("COPY --from=build", ["/app"], "./"),
      ...jsImageEnd({
        linux: "debian",
        entrypoint: jsEntrypointSh({
          runtime: "deno",
          folder: entry.folder,
          web:
            app?.serve === true
              ? [
                  ...["deno", "serve", ...locked, "--host", "0.0.0.0", "--port", String(port)],
                  ...allowed,
                  entry.file,
                ]
              : ["deno", "run", ...locked, ...allowed, entry.file],
        }),
        // DENO_USE_CGROUPS sizes V8's heap from the container's memory limit.
        env: { ...settings, DENO_USE_CGROUPS: "1" },
        kept,
        planFile,
        port,
      }),
      "",
    ].join("\n"),
  );
}
