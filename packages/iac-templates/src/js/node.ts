/**
 * Feature 086's `jsRuntime: "node"` (T8603): the Node.js images OpsCrew already writes
 * (`nodeServerDockerfile`, `nextStandaloneDockerfile`), hardened. They run as uid 10001 under tini
 * with the app's files root's and a heap sized from the container's memory (`nodeMemorySh`), and
 * install private packages with the npm token as a build secret.
 */
import type { KeptFolders, NodeHardening } from "../docker/stacks";
import { runtimeNote } from "./app";
import { jsEntrypointSh, NEXT_CACHE, shWord } from "./entrypoint";
import { jsImageEnd, npmTokenMount, tiniStages } from "./image";

/** What {@link nodeHardening} hardens the image with. */
export interface NodeHardeningOptions {
  port: number;
  planFile: string;
  kept: KeptFolders;
  /** The plan's `NPM_TOKEN` is a build secret: the install steps mount it. */
  npmToken: boolean;
}

/** `cd <folder> && <command>`, as detection and OpsCrew's own scripts write it. */
const IN_FOLDER = /^cd ([A-Za-z0-9_@%+=:,./-]+) && (.+)$/;
/** A command of plain words that starts with a program, not with a variable. */
const PLAIN_COMMAND = /^[A-Za-z0-9_@%+:,./-]+(?: [A-Za-z0-9_@%+=:,./-]+)*$/;

/** How the entrypoint starts `command`: `exec` on a program when it can, so that gets SIGTERM. */
function webCommand(command: string): { folder: string; web: string[] | string } {
  const [, folder, rest] = IN_FOLDER.exec(command) ?? [];
  if (folder !== undefined && rest !== undefined && PLAIN_COMMAND.test(rest)) {
    return { folder: folder.startsWith("/") ? folder : `/app/${folder}`, web: rest.split(" ") };
  }
  const plain = PLAIN_COMMAND.test(command) && !/^(?:cd|exec|export|set|if) /.test(command);
  return { folder: "/app", web: plain ? command.split(" ") : command };
}

/** The {@link NodeHardening} of the image for `options`. */
export function nodeHardening(options: NodeHardeningOptions): NodeHardening {
  const { port, planFile, kept } = options;
  return {
    stages: [...runtimeNote("node", planFile), ...tiniStages()],
    installMount: npmTokenMount(options.npmToken),
    nextBuild: (dir) => {
      const folders = dir === "." ? ["/out/.next"] : ["/out/.next", `/out/${dir}/.next`];
      return [
        "# Next.js writes its image and fetch cache while it runs: it goes to /tmp, since the image is",
        "# read-only.",
        `RUN for next in ${folders.map(shWord).join(" ")}; do if [ -d "$next" ]; then rm -rf "$next/cache" && ln -s ${NEXT_CACHE} "$next/cache"; fi; done`,
      ];
    },
    end: (start, kind) =>
      jsImageEnd({
        linux: "alpine",
        entrypoint: jsEntrypointSh({
          runtime: "node",
          ...webCommand(start),
          ...(kind === "next" ? { folders: [NEXT_CACHE] } : {}),
        }),
        // npm writes its cache and logs when it starts a script, and may look for a newer npm.
        env: { NPM_CONFIG_CACHE: "/tmp/.npm", NPM_CONFIG_UPDATE_NOTIFIER: "false" },
        kept,
        planFile,
        port,
      }),
  };
}
