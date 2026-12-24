/**
 * What the firewall of the server a second app shares lets in on the web ports, as it was applied
 * and as its first app's plan asks, against how this app's website is served (spec 108, FR-10805,
 * FR-10807). Design, provision, status, verify and secure all read this one answer.
 */
import { join } from "node:path";
import type { CheckResult } from "@opscrew/contracts";
import type { ProjectPaths } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import {
  sharesWebFromCloudflare,
  tunnelMode,
  usesCompactEdgeCidrs,
  webOnlyFromCloudflare,
} from "@opscrew/iac-templates";
import {
  activeEdgeProvider,
  type DeployPlan,
  readOptionalDeployedPlan,
} from "@opscrew/plan-schema";
import { z } from "zod";
import { checkResult } from "../shared/check-results";
import { readValidJson } from "../shared/files";
import type { OwnShares } from "../shared/server-record";
import { servesWeb } from "./first-app";
import { firstAppPaths, readShares } from "./reference";

/** Which addresses ports 80 and 443 let in. */
export type WebSources = "everyone" | "cloudflare";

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
  /** Its plan (in the facts, as it was exported); absent when it couldn't be read. */
  plan?: DeployPlan;
  /** What the files of its last provision open, in its folder ({@link firstAppWeb}). */
  lastRun?: WebSources;
}

/** What doesn't fit between the firewall and this app's website, and what changes it. */
export interface WebPortsNotice {
  /**
   * `past`: everyone reaches the site past Cloudflare's proxy. `cut-off`: its visitors don't reach
   * it. `unreadable`: the first app's plan couldn't be read.
   */
  kind: "past" | "cut-off" | "unreadable";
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
   * What the firewall lets in since its last apply; absent when the plan couldn't be read, and when
   * it lets only another edge provider in.
   */
  applied?: WebSources;
  /** What the first app's plan asks for, which its next provision applies. */
  planned?: WebSources;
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

/** The web ports' sources in a root's committed `terraform.tfvars.json`. */
const LastRunSchema = z.object({ http_allowed_cidrs: z.array(z.string()) });

/**
 * The first app `plan`, whose repository folder is `root`, for {@link webPorts}: with what the files
 * of its last provision open (the committed `terraform.tfvars.json`, as its own provision reads
 * them), when they are there.
 */
export async function firstAppWeb(
  root: string,
  plan: DeployPlan,
): Promise<FirstAppWeb & { plan: DeployPlan }> {
  const file = join(root, plan.infra.dir, "terraform.tfvars.json");
  const cidrs = (await readValidJson(file, LastRunSchema))?.http_allowed_cidrs;
  return {
    app: plan.app.name,
    root,
    plan,
    ...(cidrs === undefined
      ? {}
      : { lastRun: cidrs.includes("0.0.0.0/0") ? "everyone" : "cloudflare" }),
  };
}

/**
 * The edge provider in front of the first app's own website when it isn't Cloudflare, by name, and
 * whether the server's firewall lets only its addresses in (Fastly's; it is open for the others).
 */
function otherEdge(plan: DeployPlan): { name: string; limited: boolean } | undefined {
  const edge = servesWeb(plan) ? activeEdgeProvider(plan) : undefined;
  if (edge === undefined || edge === "cloudflare") return undefined;
  return { name: edgeProvider(edge).displayName, limited: usesCompactEdgeCidrs(plan) };
}

/** Whose addresses alone reach the web ports of the first app's server, once a site is cut off. */
export function limitedTo(plan: DeployPlan): string {
  return otherEdge(plan)?.name ?? "Cloudflare";
}

/**
 * What the firewall lets in since the first app's last apply. `deployment.sharedWeb` wins. Without
 * it a `target.sharedWeb` was never applied, as each apply of one is recorded. Else the files of the
 * last provision say it, which design leaves as they were: a first app that gained or gave up a
 * website of its own since then isn't provisioned that way yet. Without them (the server's facts)
 * it is what the plan asks.
 */
function appliedSources(
  plan: DeployPlan,
  planned: WebSources,
  lastRun: WebSources | undefined,
): WebSources {
  if (plan.deployment.sharedWeb !== undefined) return plan.deployment.sharedWeb;
  if (sharesWebFromCloudflare(plan)) return "everyone";
  return lastRun ?? planned;
}

/**
 * Whether the firewall of the server of `first` fits a website served as `serving` says. The first
 * app's design writes `target.sharedWeb` and only its provision changes the firewall
 * ({@link appliedSources}), so a site that doesn't fit gets the commands still missing. A first app
 * with a website decides the ports with its own serving, so a notice only names its provision.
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
  // Beside a website behind another edge provider no command of the first app's makes it fit.
  const other = otherEdge(plan);
  if (other !== undefined) {
    const open = { serving, applied: "everyone", planned: "everyone" } as const;
    if (serving === "tunnel") return { serving };
    if (!other.limited && serving !== "cloudflare") return open;
    const how = serving === "cloudflare" ? "behind Cloudflare's proxy" : "with DNS only";
    const step = () => `Serve "${app}" ${how} too, or give this site a server of its own.`;
    const why = `"${app}" is served through ${other.name}`;
    return other.limited
      ? {
          serving,
          notice: notice(
            "cut-off",
            `This site can't be reached: ${why}, so the firewall of its server lets only ${other.name}'s addresses reach ports 80 and 443.`,
            step,
          ),
        }
      : {
          ...open,
          notice: notice(
            "past",
            `This site can also be reached past Cloudflare's proxy: ${why}, so the firewall of its server lets everyone reach ports 80 and 443.`,
            step,
          ),
        };
  }
  const planned: WebSources = webOnlyFromCloudflare(plan) ? "cloudflare" : "everyone";
  const applied = appliedSources(plan, planned, first.lastRun);
  const state = { serving, applied, planned };
  const wanted: WebSources = serving === "cloudflare" ? "cloudflare" : "everyone";
  if (serving === "tunnel" || applied === wanted) return state;
  if (servesWeb(plan) && planned !== wanted) return state;
  const facts = first.root === undefined;
  const lets =
    wanted === "cloudflare"
      ? "lets only Cloudflare's addresses reach ports 80 and 443"
      : "lets everyone reach ports 80 and 443";
  const has = wanted === "cloudflare" ? "target.sharedWeb: cloudflare" : "target.sharedWeb";
  // A website of its own, gained or given up since its last provision, changed what its plan asks.
  const ownWebsite =
    servesWeb(plan) || (wanted === "everyone" && plan.deployment.sharedWeb === undefined);
  const changed = ownWebsite
    ? "isn't provisioned yet"
    : `${wanted === "cloudflare" ? "already has" : "no longer has"} ${has}`;
  const step = (place: string) =>
    planned === wanted
      ? `In the ${place}, run \`opscrew provision\`: its plan ${changed}, and the firewall then ${lets}.`
      : `In the ${place}, run \`opscrew design\`, then \`opscrew provision\`: its plan then has ${wanted === "cloudflare" ? "" : "no "}${has}, and the firewall ${lets}.`;
  if (wanted === "cloudflare") {
    const message = facts
      ? `The facts this app has of "${app}"'s server don't say that its firewall lets only Cloudflare's addresses reach ports 80 and 443. If it doesn't yet, this site can also be reached past Cloudflare's proxy.`
      : `This site can also be reached past Cloudflare's proxy: the firewall of "${app}"'s server lets everyone reach ports 80 and 443.`;
    return { ...state, notice: notice("past", message, step) };
  }
  const message = facts
    ? `The facts this app has of "${app}"'s server say that its firewall lets only Cloudflare's addresses reach ports 80 and 443. If it still does, this site can't be reached: it isn't behind Cloudflare's proxy.`
    : `This site can't be reached: the firewall of "${app}"'s server lets only Cloudflare's addresses reach ports 80 and 443, and this site isn't behind Cloudflare's proxy.`;
  return { ...state, notice: notice("cut-off", message, step) };
}

/**
 * The first app of the second app `plan` for {@link webPorts}, from this app's reference to it: its
 * folder on this computer or the server's facts. `undefined` for any other app, or when this
 * computer has no reference. A plan that is missing or damaged there is left out, never an error:
 * this app's own commands go on.
 */
export async function readFirstAppWeb(
  deps: { paths: ProjectPaths },
  plan: DeployPlan,
): Promise<FirstAppWeb | undefined> {
  if (plan.target.provider !== "own" || plan.target.shares === undefined) return undefined;
  const ref = await readShares(deps.paths);
  if (ref === undefined) return undefined;
  if ("facts" in ref) return { app: ref.facts.plan.app.name, plan: ref.facts.plan };
  const first = await firstPlanIn(deps, ref);
  return first === undefined
    ? { app: plan.target.shares.app, root: ref.root }
    : firstAppWeb(ref.root, first);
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
      ? await firstAppWeb(ref.root, first)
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
