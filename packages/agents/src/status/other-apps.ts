/**
 * The apps from other repositories on the first app's server OpsCrew created, as its `status`
 * names them (spec US2 #5, FR-3015): their records, read through the first app's deploy login.
 * A second app's `status` says which of its public ports the first app's plan doesn't open yet
 * (feature 094, FR-9428); whether that firewall fits its website is `../shares/web-ports.ts`'s.
 */
import { type AppRecord, type HostFacts, readableRecords } from "@opscrew/connector-ssh-host";
import { listText, type ProjectPaths } from "@opscrew/core";
import { sharesWebFromCloudflare } from "@opscrew/iac-templates";
import { allPublicPortsOf, type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import type { OwnShares } from "../shared/server-record";
import { servesWeb } from "../shares/first-app";
import {
  type OtherAppsDeps,
  type OtherAppsServices,
  otherAppsOnServer,
  repositoryOf,
} from "../shares/guard";
import { hasFirstAppFolder, readShares } from "../shares/reference";
import { proxiedWebsites } from "../shares/web";
import { firstAppPlace, firstPlanIn, readFirstAppWeb, siteServing } from "../shares/web-ports";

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
 * app, `first`, doesn't list in `target.sharedPorts` yet, so the server's firewall keeps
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
 * What opens the second app's `ports` in the firewall of the server of `first` (its name),
 * whose repository folder is `root`, unknown to an app that has the server's facts (spec FR-9428).
 */
export function sharedPortsStep(
  ports: readonly string[],
  first: string,
  root: string | undefined,
): string {
  return `in the ${firstAppPlace(first, root)}, run \`opscrew design\`, then \`opscrew provision\`: its plan then lists ${listText(ports)} in target.sharedPorts, and the firewall opens ${ports.length === 1 ? "it" : "them"}`;
}

/**
 * What stays limited once the second app `plan` (a website behind Cloudflare's proxy) leaves the
 * server `facts` were read from, when no other website there is behind it: the web ports in the
 * first app's plan (spec FR-10807), which cuts off a later site that isn't behind it. `ref` is this
 * app's reference to the first app, read before the removal forgets it; when its folder isn't on this
 * computer, as in CI, the plan may still limit them. None for any other app, or while a record there
 * can't be read: the first app's design decides then.
 */
export async function removedSiteLines(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
  facts: HostFacts,
  ref: OwnShares | undefined,
): Promise<string[]> {
  if (siteServing(plan) !== "cloudflare" || ref === undefined) return [];
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return [];
  if (facts.apps.some((app) => app.record === null)) return [];
  const others = readableRecords(facts.apps).filter(
    (record: AppRecord) => record.app !== plan.app.name,
  );
  if (proxiedWebsites(others).length > 0) return [];
  // From the server's facts OpsCrew knows only what the plan said when they were exported.
  const known = hasFirstAppFolder(ref) ? ref.root : undefined;
  const first = "facts" in ref ? ref.facts.plan : await firstPlanIn(deps, ref);
  if (first === undefined && known !== undefined) return [];
  if (first !== undefined && servesWeb(first)) return [];
  if (first !== undefined && known !== undefined && !sharesWebFromCloudflare(first)) return [];
  const name = first?.app.name ?? plan.target.shares.app;
  return [
    `The plan of "${name}" ${known === undefined ? "may still let" : "still lets"} only Cloudflare's addresses reach ports 80 and 443 (target.sharedWeb), which no website there needs now. A later website there that isn't behind Cloudflare's proxy can't be reached until you open them to everyone again: in the ${firstAppPlace(name, known)}, run \`opscrew design\`, then \`opscrew provision\`.`,
  ];
}

/**
 * What stays open once the second app `plan` is removed: its public ports the plan of its first
 * app still lists in `target.sharedPorts`, so the server's cloud firewall lets them in, with the
 * step that closes them. When this computer can't read the first app's plan, or has it only in the
 * server's facts, as it was when they were exported (feature 095), every public port of the app may
 * be one. None for any other app, and once the first app's plan lists none of them.
 */
export async function removedAppPortsLines(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<string[]> {
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return [];
  const own = allPublicPortsOf(plan).map((entry) => `${entry.port}/${entry.protocol}`);
  if (own.length === 0) return [];
  const name = plan.target.shares.app;
  const ref = await readShares(deps.paths);
  // The app is gone by now: a first app's folder that can't be read only makes the line less exact.
  const first = ref === undefined || "facts" in ref ? undefined : await firstPlanIn(deps, ref);
  const closed = first === undefined ? [] : portsNotShared(plan, first);
  const ports = own.filter((rule) => !closed.includes(rule));
  if (ports.length === 0) return [];
  const one = ports.length === 1;
  const folder = first === undefined || ref === undefined || "facts" in ref ? "" : ` (${ref.root})`;
  const state =
    first === undefined
      ? `The firewall of "${name}"'s server may still let ${listText(ports)} in`
      : `${listText(ports)} ${one ? "is" : "are"} still open in the firewall of "${name}"'s server, though nothing of this app answers there`;
  return [
    `${state}. To close ${one ? "it" : "them"}, in the folder of "${name}"${folder}, run \`opscrew design\`, then \`opscrew provision\`.`,
  ];
}

/**
 * The second app's status line while its first app's plan, read from the first app's folder on
 * this computer, doesn't list its public ports (spec FR-9428): `2466/udp and 2467/udp aren't open
 * in the firewall of "shop"'s server yet: …`. The server's facts hold that plan as it was exported
 * (feature 095), so with them the line says only that they don't list the ports. None for any other
 * app, once every port is listed, or when this computer has no reference to the first app. A plan
 * there that is missing or damaged is said instead, and status goes on.
 */
export async function secondAppPortsLines(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<string[]> {
  const wanted = allPublicPortsOf(plan).map((entry) => `${entry.port}/${entry.protocol}`);
  if (wanted.length === 0) return [];
  const first = await readFirstAppWeb(deps, plan);
  if (first === undefined) return [];
  const { app, root } = first;
  if (first.plan === undefined) {
    if (first.away === true) {
      return [
        `The folder of "${app}" isn't on this computer, so OpsCrew can't read in its plan whether the firewall of its server lets ${listText(wanted)} in.`,
      ];
    }
    return [
      `OpsCrew couldn't read the plan of "${app}", so it doesn't know whether the firewall of its server lets ${listText(wanted)} in.`,
    ];
  }
  const ports = portsNotShared(plan, first.plan);
  if (ports.length === 0) return [];
  const one = ports.length === 1;
  return root === undefined
    ? [
        `The facts this app has of "${app}"'s server don't list ${listText(ports)} in target.sharedPorts. If its firewall doesn't let ${one ? "it" : "them"} in yet: ${sharedPortsStep(ports, app, undefined)}.`,
      ]
    : [
        `${listText(ports)} ${one ? "isn't" : "aren't"} open in the firewall of "${app}"'s server yet: ${sharedPortsStep(ports, app, root)}.`,
      ];
}
