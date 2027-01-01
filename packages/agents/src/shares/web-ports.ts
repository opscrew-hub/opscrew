/**
 * What the firewall of the server a second app shares lets in on the web ports, as it was applied
 * and as its first app's plan asks, against how this app's website is served (spec 108, FR-10805,
 * FR-10807). Design, provision, status, verify and secure all read this one answer.
 */
import type { CheckResult } from "@opscrew/contracts";
import type { ProjectPaths } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { tunnelMode, webPortsOpenTo } from "@opscrew/iac-templates";
import {
  activeEdgeProvider,
  type DeployPlan,
  readOptionalDeployedPlan,
  type WebPortsOpenTo,
} from "@opscrew/plan-schema";
import { sinceStoppedApply } from "../provision/takeover";
import { checkResult } from "../shared/check-results";
import { appliedWebPorts } from "../shared/provisioned-plan";
import type { OwnShares } from "../shared/server-record";
import { servesWeb } from "./first-app";
import { firstAppPaths, isFolderHere, readShares } from "./reference";

/**
 * How a website is served: through Cloudflare's proxy, with DNS only, behind another edge provider,
 * or through a Cloudflare Tunnel, which needs no open port.
 */
export type SiteServing = "cloudflare" | "dns-only" | "edge" | "tunnel";

/** The first app as this computer knows it: what {@link webPorts} reads of it. */
export interface FirstAppWeb {
  /** Its name. */
  app: string;
  /** Its repository folder here; absent when this app has only the server's facts. */
  root?: string;
  /** This app knows it by a folder that isn't on this computer, as in CI (#783). */
  away?: true;
  /** Its plan (in the facts, as it was exported); absent when it couldn't be read. */
  plan?: DeployPlan;
}

/** What doesn't fit between the firewall and this app's website, and what changes it. */
export interface WebPortsNotice {
  /**
   * `past`: everyone reaches the site past Cloudflare's proxy. `cut-off`: its visitors don't reach
   * it. `unknown`: nothing says whom the firewall lets in since its last apply. `unreadable`: the
   * first app's plan couldn't be read.
   */
  kind: "past" | "cut-off" | "unknown" | "unreadable";
  message: string;
  /** The step in the first app's project, as a sentence, with its folder here when it is known. */
  step: string;
  /** The same without that folder, for a report or a plan the repository keeps. */
  reported: string;
}

/** The web ports of the server a second app's website shares ({@link webPorts}). */
export interface WebPorts {
  serving: SiteServing;
  /**
   * Whom the firewall lets in since its last apply; absent when nothing says it, and when the plan
   * couldn't be read.
   */
  applied?: WebPortsOpenTo;
  /** Whom the first app's plan asks for, which its next provision applies. */
  planned?: WebPortsOpenTo;
  /** Absent when the firewall fits the site. */
  notice?: WebPortsNotice;
}

/** How the website of `plan` is served, or `undefined` when it has none on another app's server. */
export function siteServing(plan: DeployPlan): SiteServing | undefined {
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return undefined;
  if (!servesWeb(plan)) return undefined;
  if (tunnelMode(plan)) return "tunnel";
  const edge = activeEdgeProvider(plan);
  if (edge === undefined) return "dns-only";
  return edge === "cloudflare" ? "cloudflare" : "edge";
}

/** The first app's folder or project in a sentence; {@link FirstAppWeb.root}. */
export function firstAppPlace(app: string, root: string | undefined): string {
  return root === undefined ? `project of "${app}"` : `folder of "${app}" (${root})`;
}

/**
 * The first app `plan` for {@link webPorts}, from its repository folder's `paths`: while an apply
 * that stopped halfway left its marker there, nothing says whom the firewall lets in.
 */
export async function firstAppWeb(
  paths: Pick<ProjectPaths, "root" | "stateDir">,
  plan: DeployPlan,
): Promise<FirstAppWeb & { plan: DeployPlan }> {
  return { app: plan.app.name, root: paths.root, plan: await sinceStoppedApply(paths, plan) };
}

/** Whom `openTo` lets reach the web ports, in a sentence. */
export function letsIn(openTo: WebPortsOpenTo): string {
  return openTo === "any" ? "everyone" : `only ${edgeProvider(openTo).displayName}'s addresses`;
}

/**
 * Whether the firewall of the server of `first` fits a website served as `serving` says. The first
 * app's design writes `target.sharedWeb` and only its provision changes the firewall
 * (`appliedWebPorts`), so a site that doesn't fit gets the commands still missing. A first app with
 * a website decides the ports with its own serving, so when its next provision doesn't make them
 * fit either, the notice says what in that serving to change.
 */
export function webPorts(serving: SiteServing, first: FirstAppWeb): WebPorts {
  const { app, plan } = first;
  const notice = (
    kind: WebPortsNotice["kind"],
    message: string,
    step: (place: string) => string,
  ): WebPortsNotice => ({
    kind,
    message,
    step: step(firstAppPlace(app, first.root)),
    reported: step(firstAppPlace(app, undefined)),
  });
  if (plan === undefined) {
    if (serving === "tunnel") return { serving };
    if (first.away === true) {
      return {
        serving,
        notice: notice(
          "unreadable",
          `The folder of "${app}" isn't on this computer, so OpsCrew can't read in its plan whether the firewall of its server lets the right visitors reach ports 80 and 443.`,
          () =>
            `Run \`opscrew status\` for this app on a computer that has the folder of "${app}": it says whether the firewall fits this site.`,
        ),
      };
    }
    return {
      serving,
      notice: notice(
        "unreadable",
        `OpsCrew couldn't read the plan of "${app}", so it doesn't know whether the firewall of its server lets the right visitors reach ports 80 and 443.`,
        (place) =>
          `Check that the ${place} has its plan: \`opscrew status\` there says what is wrong with it.`,
      ),
    };
  }
  const planned = webPortsOpenTo(plan);
  const applied = appliedWebPorts(plan);
  const state = { serving, planned, ...(applied === undefined ? {} : { applied }) };
  const wanted = serving === "cloudflare" ? "cloudflare" : "any";
  if (serving === "tunnel" || applied === wanted) return state;
  const step = firstAppStep(plan, wanted, applied);
  const facts = first.root === undefined;
  if (applied === undefined) {
    const doubt =
      wanted === "any"
        ? "it can't tell whether visitors reach this site"
        : "it can't tell whether visitors reach this site, and only through Cloudflare's proxy";
    // The facts are of when they were exported: this app learns of a later provision from new ones.
    const again = facts
      ? " Then export the server's facts there again (`opscrew shares export`) and run this app's `opscrew interview` with them."
      : "";
    return {
      ...state,
      notice: notice(
        "unknown",
        `OpsCrew doesn't know whom the firewall of "${app}"'s server lets reach ports 80 and 443, so ${doubt}.`,
        (place) => `${step(place)}${again}`,
      ),
    };
  }
  const kind = applied === "any" ? "past" : "cut-off";
  const consequence =
    kind === "past"
      ? "This site can also be reached past Cloudflare's proxy"
      : "This site can't be reached";
  const lets = `lets ${letsIn(applied)} reach ports 80 and 443`;
  const edge = servesWeb(plan) ? activeEdgeProvider(plan) : undefined;
  if (edge !== undefined && edge !== "cloudflare" && applied === planned) {
    const through = `"${app}" is served through ${edgeProvider(edge).displayName}`;
    return {
      ...state,
      notice: notice(
        kind,
        `${consequence}: ${through}, so the firewall of its server ${lets}.`,
        step,
      ),
    };
  }
  if (kind === "past") {
    const message = facts
      ? `The facts this app has of "${app}"'s server don't say that its firewall lets only Cloudflare's addresses reach ports 80 and 443. If it doesn't yet, this site can also be reached past Cloudflare's proxy.`
      : `${consequence}: the firewall of "${app}"'s server ${lets}.`;
    return { ...state, notice: notice(kind, message, step) };
  }
  const behind = `behind ${edgeProvider(applied).displayName}'s proxy`;
  const message = facts
    ? `The facts this app has of "${app}"'s server say that its firewall ${lets}. If it still does, this site can't be reached: it isn't ${behind}.`
    : `${consequence}: the firewall of "${app}"'s server ${lets}, and this site isn't ${behind}.`;
  return { ...state, notice: notice(kind, message, step) };
}

/**
 * What to do in the first app's project so that the firewall opens the web ports to `wanted`, whom
 * it lets in now being `applied` (`undefined`: unknown), by the place that names that project.
 */
function firstAppStep(
  plan: DeployPlan,
  wanted: "any" | "cloudflare",
  applied: WebPortsOpenTo | undefined,
): (place: string) => string {
  const planned = webPortsOpenTo(plan);
  const then = `lets ${letsIn(wanted)} reach ports 80 and 443`;
  const limits = wanted === "cloudflare";
  if (planned === wanted) {
    const why =
      applied === undefined
        ? "its last run left no record of it"
        : limits && !servesWeb(plan)
          ? "its plan already has target.sharedWeb: cloudflare"
          : "its plan isn't provisioned yet";
    return (place) =>
      `In the ${place}, run \`opscrew provision\`: ${why}, and the firewall then ${then}.`;
  }
  if (!servesWeb(plan)) {
    const has = limits ? "target.sharedWeb: cloudflare" : "no target.sharedWeb";
    return (place) =>
      `In the ${place}, run \`opscrew design\`, then \`opscrew provision\`: its plan then has ${has}, and the firewall ${then}.`;
  }
  // The first app's own serving decides, and its provision doesn't make the ports fit this site.
  if (applied === undefined) {
    return (place) =>
      `In the ${place}, run \`opscrew provision\`: its last run left no record of it, and OpsCrew then knows.`;
  }
  if (limits && activeEdgeProvider(plan) === "cloudflare") {
    return (place) =>
      `In the ${place}, set security.httpAllowedFrom: edge in its plan and run \`opscrew provision\`: the firewall then ${then}. Or give this site a server of its own.`;
  }
  const how = limits ? "behind Cloudflare's proxy" : "with DNS only";
  return () => `Serve "${plan.app.name}" ${how} too, or give this site a server of its own.`;
}

/**
 * The first app of the second app `plan` for {@link webPorts}, from this app's reference to it: its
 * folder on this computer or the server's facts. `undefined` for any other app, or when this
 * computer has no reference. A folder that isn't here, or a plan that is missing or damaged there,
 * is left out, never an error: this app's own commands go on.
 */
export async function readFirstAppWeb(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<FirstAppWeb | undefined> {
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return undefined;
  const ref = await readShares(deps.paths);
  if (ref === undefined) return undefined;
  if ("facts" in ref) return { app: ref.facts.plan.app.name, plan: ref.facts.plan };
  if (!isFolderHere(ref.root)) return { app: plan.target.shares.app, away: true };
  const first = await firstPlanIn(deps, ref);
  return first === undefined
    ? { app: plan.target.shares.app, root: ref.root }
    : firstAppWeb(firstAppPaths(deps.paths, ref), first);
}

/** The first app's plan in the folder of `ref`, or `undefined` when it is missing or damaged. */
export async function firstPlanIn(
  deps: { paths: ProjectPaths },
  ref: Exclude<OwnShares, { facts: unknown }>,
): Promise<DeployPlan | undefined> {
  try {
    return await readOptionalDeployedPlan(firstAppPaths(deps.paths, ref).files.plan);
  } catch {
    return undefined;
  }
}

/** {@link webPorts} for the second app `plan`; `undefined` for any other app, or one with no website. */
export async function siteWebPorts(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<WebPorts | undefined> {
  const serving = siteServing(plan);
  if (serving === undefined) return undefined;
  const first = await readFirstAppWeb(deps, plan);
  return first === undefined ? undefined : webPorts(serving, first);
}

/**
 * {@link webPorts} for a command that has read the first app's plan already (`first`): design,
 * before this app's own plan is written, and provision.
 */
export async function webPortsBeside(
  deps: { paths: ProjectPaths },
  serving: SiteServing,
  first: DeployPlan,
): Promise<WebPorts> {
  const ref = await readShares(deps.paths);
  return webPorts(
    serving,
    ref !== undefined && "root" in ref
      ? await firstAppWeb(firstAppPaths(deps.paths, ref), first)
      : { app: first.app.name, plan: first },
  );
}

/**
 * The last lines of a move for the website of the second app `plan`, while the firewall of its first
 * app's server doesn't fit it: what is wrong and the first app's step; none otherwise.
 */
export async function movedSiteLines(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<string[]> {
  const notice = (await siteWebPorts(deps, plan))?.notice;
  return notice === undefined ? [] : [`${notice.message} ${notice.step}`];
}

/**
 * A second app's website that the firewall of its first app's server doesn't fit (`notice`: reached
 * past Cloudflare's proxy, or not at all, or unknown), as a check that warns with the first app's
 * step (spec 108, FR-10805, FR-10807); none otherwise.
 */
export function sharedWebPortsCheck(notice: WebPortsNotice | undefined): CheckResult[] {
  if (notice === undefined) return [];
  return [
    checkResult(
      "shared-web-ports",
      "The server's firewall fits how this site is served",
      "medium",
      "warn",
      notice.message,
      { remediation: notice.reported },
    ),
  ];
}
