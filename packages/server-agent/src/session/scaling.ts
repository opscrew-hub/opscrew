/**
 * What the autoscaling controller decided for this server's copy of a worker (feature 100), from the
 * list it keeps for the deploys. Copies on other servers have no agent and are unknown here.
 */
import { ACTIVE_WORKERS_DIR, type AgentFiles } from "./io";

/** The app's server in the controller's lists; the agent runs only there. */
const THIS_SERVER = "app";

/** Far more than a list of every server a plan may name. */
const MAX_LIST_BYTES = 4096;

/** Whole lines, each a server's name. */
const LIST = /^(?:[a-z][a-z0-9-]*\n)*$/;

/**
 * Whether autoscaling keeps `worker` stopped on this server: its list is there and doesn't name the
 * server, as the deploys read it. `undefined` when the list is missing, half-written or not a list,
 * so nothing is claimed. Only the answer leaves the agent, never the file's content.
 */
export async function stoppedByAutoscaling(
  files: AgentFiles,
  worker: string,
): Promise<boolean | undefined> {
  const path = `${ACTIVE_WORKERS_DIR}/${worker}`;
  try {
    if ((await files.stat(path)).size > MAX_LIST_BYTES) return undefined;
    const text = await files.readFile(path);
    return LIST.test(text) ? !text.split("\n").includes(THIS_SERVER) : undefined;
  } catch {
    return undefined;
  }
}
