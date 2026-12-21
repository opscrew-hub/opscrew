/**
 * The apps from other repositories on the first app's server OpsCrew created, as its `status`
 * names them (spec US2 #5, FR-3015): their records, read through the first app's deploy login.
 * A second app's `status` says which of its public ports the first app's plan doesn't open yet
 * (feature 094, FR-9428).
 */
import { listText, type ProjectPaths } from "@opscrew/core";
import {
  allPublicPortsOf,
  type DeployPlan,
  isCloudTarget,
  readOptionalArtifact,
} from "@opscrew/plan-schema";
import {
  type OtherAppsDeps,
  type OtherAppsServices,
  otherAppsOnServer,
  repositoryOf,
} from "../shares/guard";
import { firstAppPaths, readShares } from "../shares/reference";

/**
 * `Also on this server: inventory (github.com/example/inventory).`: each app from another
 * repository whose record is on the server of `plan`, with its data kept when that is all it
 * left, and each one whose record OpsCrew can't read; none on another kind of target, without a
 * deployment, when the server holds no other app, or when OpsCrew couldn't look (status reads the
 * server for its components first, and says when it can't).
 */
export async function otherAppsLines(
  deps: OtherAppsDeps,
  plan: DeployPlan,
  services: OtherAppsServices,
): Promise<string[]> {
  const found = await otherAppsOnServer(deps, plan, { services });
  if (!found.reached) return [];
  const apps = [
    ...found.apps.map((record) => {
      const from = repositoryOf(record);
      const notes = [
        ...(from === undefined ? [] : [from]),
        ...(record.state === "active" ? [] : ["only its data kept"]),
      ];
      return notes.length === 0 ? record.app : `${record.app} (${notes.join(", ")})`;
    }),
    ...found.unreadable.map((app) => `${app} (an app whose record OpsCrew can't read)`),
  ];
  return apps.length === 0 ? [] : [`Also on this server: ${listText(apps)}.`];
}

/**
 * The public ports of the second app `plan` (as `<port>/<protocol>`) that the plan of its first
 * app, `first`, doesn't list in `target.sharedPorts` yet, so the server's cloud firewall keeps
 * them closed (spec FR-9428); none for any other app.
 */
export function portsNotShared(plan: DeployPlan, first: DeployPlan): string[] {
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return [];
  const listed = isCloudTarget(first.target) ? (first.target.sharedPorts ?? []) : [];
  const open = new Set(listed.map((entry) => `${entry.port}/${entry.protocol}`));
  return allPublicPortsOf(plan)
    .map((entry) => `${entry.port}/${entry.protocol}`)
    .filter((rule) => !open.has(rule));
}

/**
 * What opens the second app's `ports` in the cloud firewall of the server of `first` (its name),
 * whose repository folder is `root` (spec FR-9428).
 */
export function sharedPortsStep(ports: readonly string[], first: string, root: string): string {
  return `in the folder of "${first}" (${root}), run \`opscrew design\`, then \`opscrew provision\`: its plan then lists ${listText(ports)} in target.sharedPorts, and the cloud firewall opens ${ports.length === 1 ? "it" : "them"}`;
}

/**
 * The second app's status line while its first app's plan, read from the first app's folder on
 * this computer, doesn't list its public ports (spec FR-9428): `2466/udp and 2467/udp aren't open
 * in the cloud firewall of "shop"'s server yet: …`. None for any other app, once every port is
 * listed, or when this computer has no reference to the first app or no plan in its folder.
 */
export async function secondAppPortsLines(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<string[]> {
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return [];
  if (allPublicPortsOf(plan).length === 0) return [];
  const ref = await readShares(deps.paths);
  if (ref === undefined) return [];
  const first = await readOptionalArtifact("plan", firstAppPaths(deps.paths, ref).files.plan);
  if (first === undefined) return [];
  const ports = portsNotShared(plan, first);
  if (ports.length === 0) return [];
  const verb = ports.length === 1 ? "isn't" : "aren't";
  return [
    `${listText(ports)} ${verb} open in the cloud firewall of "${first.app.name}"'s server yet: ${sharedPortsStep(ports, first.app.name, ref.root)}.`,
  ];
}
