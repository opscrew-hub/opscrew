/**
 * The apps from other repositories on the first app's server OpsCrew created, as its `status`
 * names them (spec US2 #5, FR-3015): their records, read through the first app's deploy login.
 * A second app's `status` says which of its public ports the first app's plan doesn't open yet
 * (feature 094, FR-9428), and whether its website can be reached past Cloudflare's proxy until
 * that plan limits the web ports (spec 108, FR-10805).
 */
import { type AppRecord, type HostFacts, readableRecords } from "@opscrew/connector-ssh-host";
import { listText, type ProjectPaths, upperFirst } from "@opscrew/core";
import { sharesWebFromCloudflare, webOnlyFromCloudflare } from "@opscrew/iac-templates";
import {
  allPublicPortsOf,
  type DeployPlan,
  isCloudTarget,
  readOptionalDeployedPlan,
} from "@opscrew/plan-schema";
import type { OwnShares } from "../shared/server-record";
import { servesWeb } from "../shares/first-app";
import {
  type OtherAppsDeps,
  type OtherAppsServices,
  otherAppsOnServer,
  repositoryOf,
} from "../shares/guard";
import { firstAppPaths, readShares } from "../shares/reference";
import { proxiedWebsites } from "../shares/web";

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
  const where = root === undefined ? `project of "${first}"` : `folder of "${first}" (${root})`;
  return `in the ${where}, run \`opscrew design\`, then \`opscrew provision\`: its plan then lists ${listText(ports)} in target.sharedPorts, and the firewall opens ${ports.length === 1 ? "it" : "them"}`;
}

/** Whether the second app `plan` serves a website behind Cloudflare's proxy. */
function proxiedSite(plan: DeployPlan): boolean {
  return (
    plan.target.provider === "own" &&
    plan.target.shares !== undefined &&
    servesWeb(plan) &&
    webOnlyFromCloudflare(plan)
  );
}

/**
 * Whether the website of the second app `plan` can be reached past Cloudflare's proxy: `first`, the
 * plan of its first app, has no website and doesn't limit the web ports of the server's firewall
 * yet (`target.sharedWeb`, spec FR-10805). False for a site with DNS only and any other app.
 */
export function pastCloudflare(
  plan: DeployPlan,
  first: Pick<DeployPlan, "app" | "gameServer" | "target">,
): boolean {
  return proxiedSite(plan) && !servesWeb(first) && !sharesWebFromCloudflare(first);
}

/**
 * What limits the web ports of the server of `first` (its name) to Cloudflare, whose repository
 * folder is `root`, unknown to an app that has the server's facts (spec FR-10805).
 */
export function sharedWebStep(first: string, root: string | undefined): string {
  const where = root === undefined ? `project of "${first}"` : `folder of "${first}" (${root})`;
  return `in the ${where}, run \`opscrew design\`, then \`opscrew provision\`: its plan then has target.sharedWeb: cloudflare, and the firewall lets only Cloudflare's addresses reach ports 80 and 443`;
}

/** That a second app's website can be reached past Cloudflare's proxy, and what closes that. */
export interface PastCloudflare {
  message: string;
  /** The first app's step, as a sentence, with its folder on this computer when it is known. */
  step: string;
  /** The same without that folder, for a report the repository keeps. */
  reported: string;
}

/**
 * What a second app's `status`, `verify` and `secure` say while its website can also be reached past
 * Cloudflare's proxy ({@link pastCloudflare}), from the first app's plan in its folder on this
 * computer. The server's facts hold that plan as it was exported (feature 095), so with them it says
 * only what they don't tell. `undefined` for any other app, once the first app's plan limits the web
 * ports, or when this computer can't read that plan.
 */
export async function sitePastCloudflare(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<PastCloudflare | undefined> {
  if (!proxiedSite(plan)) return undefined;
  const ref = await readShares(deps.paths);
  if (ref === undefined) return undefined;
  if ("facts" in ref) {
    const name = ref.facts.plan.app.name;
    if (!pastCloudflare(plan, ref.facts.plan)) return undefined;
    return {
      message: `The facts this app has of "${name}"'s server don't say that its firewall lets only Cloudflare's addresses reach ports 80 and 443. If it doesn't yet, this site can also be reached past Cloudflare's proxy.`,
      step: `${upperFirst(sharedWebStep(name, undefined))}.`,
      reported: `${upperFirst(sharedWebStep(name, undefined))}.`,
    };
  }
  const first = await readOptionalDeployedPlan(firstAppPaths(deps.paths, ref).files.plan);
  if (first === undefined || !pastCloudflare(plan, first)) return undefined;
  const { name } = first.app;
  return {
    message: `This site can also be reached past Cloudflare's proxy: the firewall of "${name}"'s server lets everyone reach ports 80 and 443.`,
    step: `${upperFirst(sharedWebStep(name, ref.root))}.`,
    reported: `${upperFirst(sharedWebStep(name, undefined))}.`,
  };
}

/**
 * What stays limited once the second app `plan` (a website behind Cloudflare's proxy) leaves the
 * server `facts` were read from, when no other website there is behind it: the web ports in the
 * first app's plan (spec FR-10807), which nothing breaks. `ref` is this app's reference to the first
 * app, read before the removal forgets it. None for any other app, or while a record there can't
 * be read: the first app's design decides then.
 */
export async function removedSiteLines(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
  facts: HostFacts,
  ref: OwnShares | undefined,
): Promise<string[]> {
  if (!proxiedSite(plan) || ref === undefined) return [];
  if (facts.apps.some((app) => app.record === null)) return [];
  const others = readableRecords(facts.apps).filter(
    (record: AppRecord) => record.app !== plan.app.name,
  );
  if (proxiedWebsites(others).length > 0) return [];
  // From the server's facts OpsCrew knows only what the plan said when they were exported.
  const known = "facts" in ref ? undefined : ref.root;
  const first =
    "facts" in ref
      ? ref.facts.plan
      : await readOptionalDeployedPlan(firstAppPaths(deps.paths, ref).files.plan).catch(
          () => undefined,
        );
  if (first === undefined || servesWeb(first)) return [];
  if (known !== undefined && !sharesWebFromCloudflare(first)) return [];
  const { name } = first.app;
  const where = known === undefined ? `project of "${name}"` : `folder of "${name}" (${known})`;
  return [
    `The plan of "${name}" ${known === undefined ? "may still let" : "still lets"} only Cloudflare's addresses reach ports 80 and 443 (target.sharedWeb), which no website there needs now. Nothing breaks if you leave it. To open them to everyone again, in the ${where}, run \`opscrew design\`, then \`opscrew provision\`.`,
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
  const readFirst = async () =>
    ref === undefined || "facts" in ref
      ? undefined
      : readOptionalDeployedPlan(firstAppPaths(deps.paths, ref).files.plan);
  const first = await readFirst().catch(() => undefined);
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
 * app, once every port is listed, or when this computer has no reference to the first app or no plan in its folder.
 */
export async function secondAppPortsLines(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<string[]> {
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return [];
  if (allPublicPortsOf(plan).length === 0) return [];
  const ref = await readShares(deps.paths);
  if (ref === undefined) return [];
  if ("facts" in ref) {
    const name = ref.facts.plan.app.name;
    const ports = portsNotShared(plan, ref.facts.plan);
    if (ports.length === 0) return [];
    const them = ports.length === 1 ? "it" : "them";
    return [
      `The facts this app has of "${name}"'s server don't list ${listText(ports)} in target.sharedPorts. If its firewall doesn't let ${them} in yet: ${sharedPortsStep(ports, name, undefined)}.`,
    ];
  }
  const first = await readOptionalDeployedPlan(firstAppPaths(deps.paths, ref).files.plan);
  if (first === undefined) return [];
  const ports = portsNotShared(plan, first);
  if (ports.length === 0) return [];
  const verb = ports.length === 1 ? "isn't" : "aren't";
  return [
    `${listText(ports)} ${verb} open in the firewall of "${first.app.name}"'s server yet: ${sharedPortsStep(ports, first.app.name, ref.root)}.`,
  ];
}
