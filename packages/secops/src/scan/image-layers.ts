/**
 * Internal helpers shared by the runtime checks of a built image (not exported from the package):
 * a listing script run in a throwaway container of it, its environment and its history.
 */
import type { LocalDocker } from "../deep";
import { lastLine, runLocalContainer } from "../deep/shared";

const DONE = "opscrew-probe-done";
export const IMAGE_TIMEOUT_MS = 120_000;
/** The most memory a throwaway container of the image may use, on a machine others share. */
export const IMAGE_MEMORY = "--memory=1g";

/** The image's own metadata: its environment entries and the commands of its history. */
export interface ImageMetadata {
  env: string[];
  history: string[];
}

/** The listing's values by kind. */
function parseListing(stdout: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const line of stdout.split(/\r?\n/)) {
    const space = line.indexOf(" ");
    if (space === -1) continue;
    const kind = line.slice(0, space);
    found.set(kind, [...(found.get(kind) ?? []), line.slice(space + 1)]);
  }
  return found;
}

/**
 * What `script` (POSIX `sh`) prints in a throwaway container of `image`, one `<kind> <value>` line
 * each, by kind. It runs as root, without the network and with at most 1 GB of memory. `tool` names
 * the container. Throws, saying what to do, when Docker can't run the image or the script stops
 * before its end.
 */
export async function imageListing(
  docker: LocalDocker,
  image: string,
  tool: string,
  script: string,
): Promise<Map<string, string[]>> {
  const listing = await runLocalContainer(
    docker,
    tool,
    [
      "--network=none",
      IMAGE_MEMORY,
      "--user=0",
      "--entrypoint=/bin/sh",
      image,
      "-c",
      `${script}\necho ${DONE}\n`,
    ],
    IMAGE_TIMEOUT_MS,
  );
  if (listing.exitCode !== 0 || listing.timedOut) {
    throw new Error(
      `OpsCrew couldn't look inside the image ${image} (${lastLine(listing)}). Build it and check that Docker runs (docker image inspect ${image}), then run the check again.`,
    );
  }
  if (!listing.stdout.split(/\r?\n/).includes(DONE)) {
    throw new Error(
      `OpsCrew's look inside the image ${image} stopped before it finished (${lastLine(listing)}); the image needs /bin/sh. Run the check again, and if it stops again, run the image's shell by hand to see why.`,
    );
  }
  return parseListing(listing.stdout);
}

/** The image's environment (`docker image inspect`) and history (`docker history`) commands. */
export async function imageMetadata(docker: LocalDocker, image: string): Promise<ImageMetadata> {
  const read = async (what: string, args: string[]) => {
    const result = await docker.run(args, { timeoutMs: IMAGE_TIMEOUT_MS });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(
        `OpsCrew couldn't read the ${what} of the image ${image} (${lastLine(result)}). Build it and check that Docker runs (docker image inspect ${image}), then run the check again.`,
      );
    }
    return result.stdout;
  };
  const inspected = await read("environment", [
    "image",
    "inspect",
    "--format",
    "{{json .Config.Env}}",
    image,
  ]);
  let env: unknown;
  try {
    env = JSON.parse(inspected.trim() || "null");
  } catch {
    throw new Error(
      `OpsCrew couldn't read the environment of the image ${image}: docker image inspect didn't answer with JSON. Check that the docker command is Docker's own, then run the check again.`,
    );
  }
  const history = await read("history", [
    "history",
    "--no-trunc",
    "--format",
    "{{.CreatedBy}}",
    image,
  ]);
  return {
    env: Array.isArray(env) ? env.map(String) : [],
    history: history.split(/\r?\n/),
  };
}
